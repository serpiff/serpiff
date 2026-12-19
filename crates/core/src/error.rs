//! Error type shared by all `serpiff_core` modules.

use std::path::PathBuf;

use crate::model::{RepoId, SessionId, SessionKind};

/// Errors produced by `serpiff_core`.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// A `git` subprocess exited with a non-zero status.
    #[error("git {args} failed: {stderr}")]
    Git {
        /// The arguments passed to `git` (space-joined, for display only).
        args: String,
        /// The subprocess's stderr output.
        stderr: String,
    },

    /// A string failed to parse as a [`crate::git::Sha`].
    #[error("invalid sha: {0:?}")]
    InvalidSha(String),

    /// A revision expression (branch, tag, PR ref, ...) does not exist in
    /// the repository, per `git rev-parse`'s stderr. Distinguished from the
    /// generic [`Error::Git`] so a caller (the server) can treat "you asked
    /// for a branch/base ref/PR that doesn't exist" as the client's mistake
    /// rather than a server failure.
    #[error("ref not found: {0}")]
    RefNotFound(String),

    /// Output from a git subprocess could not be parsed.
    #[error("malformed output from `git {command}`: {detail}")]
    MalformedOutput {
        /// Which git subcommand produced the unparsable output.
        command: &'static str,
        /// What was wrong with it.
        detail: String,
    },

    /// The given path is not inside a git repository.
    #[error("not a git repository: {0}")]
    NotARepo(PathBuf),

    /// A registered repository's local clone is gone (moved or deleted):
    /// opening it failed and `<path>/.git` does not exist
    /// (docs/design.md §1 "clone が見つからないとき").
    #[error("local clone not found: {0}")]
    CloneMissing(PathBuf),

    /// A relocation was asked for a repository whose current clone is still
    /// there (docs/design.md §1 "clone の付け替え"). Maps to 409
    /// `clone_not_missing`.
    #[error("the local clone at {0} is not missing")]
    CloneNotMissing(PathBuf),

    /// A relocation target is a clone of another repository. `found` is the
    /// `owner/name` of the clone's `origin`, `expected` the registered one.
    /// Maps to 409 `repo_mismatch`.
    #[error("the clone at {path} is {found}, not {expected}")]
    RepoMismatch {
        /// The (normalized) path that was offered.
        path: PathBuf,
        /// `owner/name` read from that clone's `origin`.
        found: String,
        /// `owner/name` the repository is registered as.
        expected: String,
    },

    /// A worktree path must be absolute: `git -C <repo>` makes any relative
    /// path in the following arguments resolve against `<repo>`, not the
    /// caller's current directory.
    #[error("worktree path must be absolute: {0}")]
    RelativeWorktreePath(PathBuf),

    /// An `external_worktree` given to
    /// [`crate::session::SessionService::create_session`] is not usable:
    /// the path doesn't exist, isn't a directory, isn't (the top level of)
    /// a git worktree, or its checked-out commit isn't known to the
    /// session's own clone.
    #[error("invalid external worktree {path}: {reason}")]
    InvalidExternalWorktree {
        /// The path given as `external_worktree`.
        path: PathBuf,
        /// Why it was rejected: "does not exist", "is not a directory",
        /// "not a git worktree", "not the top level of a git worktree", or
        /// "its HEAD <sha> is not a commit known to this clone (an
        /// unrelated project, or a commit not fetched here)".
        reason: String,
    },

    /// An I/O error occurred while spawning or communicating with a subprocess.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    /// A SQLite error from `rusqlite`.
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    /// `config.toml` failed to parse as TOML.
    #[error("failed to parse config.toml: {0}")]
    Toml(#[from] toml::de::Error),

    /// An HTTP request (to the GitHub API) failed at the transport level.
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),

    /// The GitHub API responded with a non-2xx status.
    #[error("github api error ({status}): {message}")]
    Github {
        /// The HTTP status code.
        status: u16,
        /// The response body (or a short description), for diagnostics.
        message: String,
    },

    /// Failed to obtain a GitHub API token (`gh auth token` or `GITHUB_TOKEN`).
    #[error("github auth error: {0}")]
    GithubAuth(String),

    /// A repository at this path is already registered. Carries the id of
    /// the repo already registered there (docs/design.md §1 "リポジトリの
    /// 登録" 409 section) — same shape as [`Error::SessionAlreadyExists`]'s
    /// own `existing`, so the server can put it in the response body as
    /// `existing_repo_id` and the UI can offer "use that repo" instead of
    /// just showing the error.
    #[error("repository already registered: {path} (repo {existing})")]
    RepoAlreadyRegistered {
        /// The path that was already registered.
        path: PathBuf,
        /// The id of the repo already registered at `path`.
        existing: RepoId,
    },

    /// A repository's `origin` remote does not point at GitHub.
    #[error("not a github remote: {0}")]
    NotGithubRemote(String),

    /// No row exists for the given id (the `&'static str` names the kind:
    /// `"repo"` or `"session"`).
    #[error("{0} not found: {1}")]
    NotFound(&'static str, i64),

    /// A repository still has sessions (one was created while it was being
    /// deleted), so its row was not removed.
    #[error("repo {0} still has sessions")]
    RepoHasSessions(i64),

    /// The requested path is not part of the session's changed-files diff.
    #[error("file not in diff: {0}")]
    FileNotInDiff(String),

    /// A commit API (docs/design.md §28) was given a `sha` that is not in the
    /// session's commit list: out of range, unknown, abbreviated or not a
    /// sha at all. Maps to 404.
    #[error("commit not in the session: {0}")]
    CommitNotFound(String),

    /// The worktree's changes (docs/design.md §69) cannot be shown right now:
    /// `code` is `worktree_missing`, `unborn_head`, `no_pull_request` or
    /// `pr_head_missing`. Maps to 409 with the code. Also what a branch
    /// without commits answers outside the Develop adoption (a Review session's
    /// creation, a new Develop worktree from it; docs/design.md §79): `unborn_head`.
    #[error("{message}")]
    ChangesUnavailable {
        /// The machine-readable reason.
        code: &'static str,
        /// The human-readable reason.
        message: String,
    },

    /// A worktree-changes snapshot (base, tree) the server does not remember
    /// (docs/design.md §69): never made, or pushed out of the recent ones, or
    /// the server restarted. Maps to 404 `snapshot_unknown`.
    #[error("worktree snapshot not known: {0}")]
    SnapshotUnknown(String),

    /// [`crate::session::SessionService::rendered_diff`] (M4 "Markdown" k3,
    /// docs/design.md §19 "レンダー差分") was asked for a path that IS part
    /// of the diff but isn't Markdown (`crate::markdown::is_markdown`) —
    /// there is no rendered view for anything else. Kept distinct from
    /// [`Error::FileNotInDiff`] (still a 404, same as that one — see
    /// `crates/server/src/error.rs`'s mapping) so the message doesn't
    /// falsely claim the path is missing from the diff entirely.
    #[error("not a markdown file: {0}")]
    NotMarkdown(String),

    /// [`crate::session::SessionService::set_decl_state`] was given a `key`
    /// that isn't one of `path`'s current declaration units: not a Go file,
    /// a file that failed to parse, or simply an unknown/stale key (e.g.
    /// from a client's cached decl list after a push changed the file).
    #[error("declaration not found: {path} #{key}")]
    DeclNotFound {
        /// The file's path.
        path: String,
        /// The declaration key that wasn't found.
        key: String,
    },

    /// A Viewed mark was made against a head the session has since left
    /// (docs/design.md §6 "見ていた head との照合"). Nothing was written.
    /// The server maps this to `409` with code `head_moved`.
    ///
    /// Distinct from [`Error::HeadMoved`] (review / comment submission),
    /// which carries no code.
    #[error("the session's head moved since it was viewed")]
    ViewedHeadMoved,

    /// The Viewed patterns are not valid (docs/design.md §40 "パターン").
    /// `line` is the 1-based line at fault, `None` when no single line is.
    /// The server maps this to `400` with code `invalid_pattern` and the
    /// `line` if there is one.
    #[error("invalid pattern: {message}")]
    InvalidPattern {
        /// The 1-based line number in the patterns text, if one is at fault.
        line: Option<u32>,
        /// What is wrong.
        message: String,
    },

    /// A repository setting out of range (`max_managed_worktrees`, docs/design.md
    /// §42). The server maps this to `400`.
    #[error("invalid setting: {0}")]
    InvalidSetting(String),

    /// A Develop worktree name or branch that is not usable
    /// (docs/design.md §59 "作成"). The server maps this to `400`.
    #[error("invalid develop worktree: {0}")]
    InvalidDevelop(String),

    /// The directory a new Develop worktree would be created in already
    /// exists (`409`, `code: "path_exists"`, docs/design.md §59).
    #[error("path already exists: {0}")]
    DevelopPathExists(PathBuf),

    /// A bot's name or purpose is not usable (docs/design.md §76). The server maps
    /// this to `400`.
    #[error("invalid bot: {0}")]
    InvalidBot(String),

    /// A bot's schedule is not usable (docs/design.md §77). The server maps this to `400`,
    /// `code: "invalid_schedule"`.
    #[error("invalid schedule: {0}")]
    InvalidSchedule(String),

    /// The bot already has the most schedules it may (`409`, `code: "too_many_schedules"`,
    /// docs/design.md §77).
    #[error("a bot has at most {0} schedules")]
    TooManySchedules(usize),

    /// Another bot has the display name, ignoring case (`409`, `code: "name_taken"`,
    /// docs/design.md §76).
    #[error("another bot has this name")]
    BotNameTaken,

    /// A bot's folder is not there (or is not a real directory), so its conversation
    /// does not start (`409`, `code: "bot_folder_missing"`, docs/design.md §76).
    #[error("the bot's folder is missing: {0}")]
    BotFolderMissing(PathBuf),

    /// A standalone chat's title is not usable (docs/design.md §104). The server maps this to
    /// `400`, `code: "invalid_chat"`.
    #[error("invalid chat: {0}")]
    InvalidChat(String),

    /// A standalone chat's folder is not there (or is not a real directory), so its conversation
    /// does not start (`409`, `code: "chat_folder_missing"`, docs/design.md §104).
    #[error("the chat's folder is missing: {0}")]
    ChatFolderMissing(PathBuf),

    /// The local branch a new Develop worktree would create already exists
    /// (`409`, `code: "branch_exists"`, docs/design.md §59).
    #[error("branch already exists: {0}")]
    DevelopBranchExists(String),

    /// A pull request's head branch is neither at hand nor fetchable from `origin`
    /// (`502`, `code: "fetch_failed"`, docs/design.md §59 "`#<番号>`").
    #[error("could not fetch {branch} from origin: {message}")]
    DevelopFetchFailed { branch: String, message: String },

    /// `git worktree remove` refused a Develop worktree that has uncommitted
    /// changes (`409`, `code: "worktree_dirty"`, docs/design.md §59 "削除").
    #[error("the worktree has uncommitted changes: {0}")]
    WorktreeDirty(PathBuf),

    /// A detached-HEAD Develop worktree holds commits that are in no branch
    /// (`409`, `code: "detached_commits"`, docs/design.md §59 "削除"):
    /// removing it would lose them.
    #[error("the worktree has commits that are in no branch: {0}")]
    DetachedCommits(PathBuf),

    /// Adopting a worktree is refused (`400`, `code` as given:
    /// `managed_worktree`, `detached_head`; docs/design.md §59 "取り込み").
    #[error("cannot add the worktree: {message}")]
    DevelopAdopt { code: &'static str, message: String },

    /// Moving a Review session to the Develop mode is refused for a reason
    /// that is a conflict with the state of things (`409`, `code` as given:
    /// `pr_not_open`, `head_moved`, `branch_in_slot`, `branch_session_exists`; docs/design.md §59 "Review のセッションを
    /// Develop へ移す").
    #[error("cannot move the session to Develop: {message}")]
    DevelopConflict {
        code: &'static str,
        message: String,
        /// The worktree the conflict is about (`branch_in_slot`: the other session's slot).
        path: Option<std::path::PathBuf>,
        /// The session the conflict is about (`branch_session_exists`: the branch's own session).
        existing: Option<SessionId>,
    },

    /// `git worktree remove` (without `--force`) refused a Develop worktree
    /// for a reason other than uncommitted changes or detached commits (a
    /// submodule, a lock...): `409`, `code: "worktree_remove_refused"`; the
    /// dialog offers `Delete anyway`.
    #[error("{message}")]
    WorktreeRemoveRefused { path: PathBuf, message: String },

    /// The Develop worktree is locked (`git worktree lock`): even `--force`
    /// does not remove it (git wants `-f -f`), so it must be unlocked first
    /// (`409`, `code: "worktree_locked"`; no `Delete anyway`).
    #[error("the worktree is locked: {0}")]
    WorktreeLocked(PathBuf),

    /// The default `develop_worktree_root` is inside (or contains) the
    /// configured `worktree_root`, so no Develop worktree can be made
    /// (`400`, `code: "develop_root_conflict"`; docs/design.md §59).
    #[error("{0}")]
    DevelopRootConflict(String),

    /// A managed worktree path already exists on disk.
    #[error("worktree already exists: {0}")]
    WorktreeExists(PathBuf),

    /// [`crate::session::SessionService::create_session`] refused to create
    /// a second session for a PR/branch that already has one in the same
    /// repo: two sessions for the same PR/branch would split their Viewed
    /// state between them and make the poller hit GitHub twice for one PR.
    /// The server maps this to `409 Conflict` and the UI offers to open
    /// `existing` instead of creating a duplicate.
    #[error("a session for {kind} already exists (session {existing})")]
    SessionAlreadyExists {
        /// The id of the session that already tracks `kind` in this repo.
        existing: SessionId,
        /// The PR/branch that already has a session.
        kind: SessionKind,
    },

    /// A row in the database contained a value that could not be
    /// interpreted (e.g. an unknown `kind` or `worktree_mode` string). This
    /// should not happen for rows written by this crate itself; it guards
    /// against a corrupted or hand-edited database.
    #[error("invalid data in store: {0}")]
    InvalidStoreData(String),

    /// An internal failure not attributable to git, SQLite, config, or the
    /// network — currently only a panicked `tokio::task::spawn_blocking`
    /// task in `serpiff-server` (see its `blocking_core`).
    #[error("internal error: {0}")]
    Internal(String),

    /// A caller-supplied path meant to be relative to a session's worktree
    /// (a `source`/LSP query `path`) is unsafe or malformed: absolute, a
    /// `..`/`.` component, or empty. See [`crate::refs::resolve_worktree_path`].
    #[error("invalid path: {0}")]
    InvalidPath(String),

    /// A path that passed [`crate::refs::resolve_worktree_path`]'s
    /// validation does not exist under the session's worktree.
    #[error("file not found in worktree: {}", .0.display())]
    PathNotFound(PathBuf),

    /// A worktree file's bytes are not valid UTF-8 text, so a position- or
    /// line-based request against it (LSP hover/definition/calls, `source`)
    /// cannot be served.
    #[error("file is not valid utf-8: {0}")]
    NotUtf8(String),

    /// A caller-supplied `line` (from an LSP query's `line`/`character`)
    /// does not exist in the file: past its last line, or the file is
    /// empty. A `character` past the end of an otherwise valid line is
    /// *not* this — it silently clamps (see
    /// [`serpiff_lsp::position_from_char`]).
    #[error("invalid position in {path}: line {line}")]
    InvalidPosition {
        /// The file the position was requested against.
        path: String,
        /// The out-of-range 1-based line number.
        line: u32,
    },

    /// `GET`/`POST /api/sessions/{id}/review` was called on a `local_branch`
    /// session — review submission only applies to a `pull_request` session
    /// (docs/design.md §16 "レビュー送信"). Maps to 404.
    #[error("not a pull request session")]
    NotPullRequest(SessionId),

    /// `POST /api/sessions/{id}/review`: GitHub's current head for the pull
    /// request no longer matches the session's own tracked `head_sha` — the
    /// PR moved (new commits pushed) since this session last refreshed, and
    /// submitting a review now would apply it to commits the reviewer
    /// hasn't seen (docs/design.md §16 "レビュー送信"). The dialog already
    /// disables Submit once `head_matches` is false; this is the server's
    /// own last-defense check for a push landing while the dialog was open.
    /// Maps to 409.
    #[error("the pull request has new commits; refresh first")]
    HeadMoved,

    /// `POST /api/sessions/{id}/promote` or `.../promote/dismiss` cannot apply
    /// (docs/design.md §1 "ブランチセッションの PR への昇格"): the session is
    /// not a `local_branch` one, the `number` is not the session's current PR
    /// candidate (it changed since the notice was shown), or the PR is no
    /// longer open. The message says which. Maps to 409.
    #[error("cannot promote: {0}")]
    PromotionConflict(String),

    /// An automatic promotion (docs/design.md §1 "自動の昇格") found, inside
    /// the session's lock, that it no longer applies, so nothing was changed:
    /// the row's `head_sha` is no longer the PR head the detection compared it
    /// with (a commit landed in between), or the PR was dismissed ("Keep as
    /// branch") in the meantime. The text says which. Never reaches a route:
    /// the manual promote sets no expected head. Maps to 409 for
    /// exhaustiveness.
    #[error("automatic promotion skipped: {0}")]
    PromotionSkipped(String),

    /// A worktree file exceeds the session's configured `max_diff_bytes`
    /// cap, checked before it's read into memory for an LSP
    /// `line`/`character` position lookup (`crate::lsp::lsp_position`/
    /// `resolve_request_position`/`char_range`) — the same cap
    /// [`crate::refs::read_source`] applies to a `source` peek, applied
    /// here for the same reason (an unbounded read of an arbitrarily large
    /// worktree file, triggered by nothing more than a pointer resting
    /// over an identifier).
    #[error("file too large for a position lookup: {0}")]
    FileTooLarge(String),

    /// An LSP `hover`/`definition`/`calls` route
    /// ([`crate::lsp::resolve_request_position`]) was asked about a path
    /// that doesn't belong to any language in serpiff's LSP language
    /// table (docs/design.md §8: currently Go/TypeScript) — a
    /// Markdown/Rust/... path (or a disabled language, checked separately
    /// by the route itself) is rejected here, before ever contacting a
    /// language server, rather than round-tripping to an empty response
    /// (or, for a declaration in a language that HAS a `serpiff-lang`
    /// outline but no configured LSP language, a server being asked about
    /// a file it never indexed at all). The server maps this to **422**
    /// `{ error }` (no `state`/`reason`) — the same shape as
    /// `serpiff_lsp::Error::Rejected` (docs/design.md §8 "エラー"): no
    /// language server is ever even asked, but the meaning to the client is
    /// the same — "this request doesn't apply here".
    #[error("no language server for this file: {0}")]
    UnsupportedLspPath(String),

    /// [`crate::session::SessionService::image_blob`]
    /// (`GET /api/sessions/{id}/blob/{side}/{*path}`, docs/design.md §2/§3,
    /// Issue #108) couldn't resolve `path` to a servable image blob at
    /// `side`: `side` wasn't `base`/`head`, `path` failed its own safety
    /// check (see that method's doc for exactly what it rejects and why),
    /// `path`'s extension isn't one [`crate::image::image_mime`]
    /// recognizes, or the blob simply doesn't exist at that revision. All
    /// four collapse to the same 404 — none of them should tell a caller
    /// which one actually applied.
    #[error("blob not found: {0}")]
    BlobNotFound(String),

    /// [`crate::session::SessionService::image_blob`]: the blob's bytes
    /// exceed [`crate::config::Config::max_image_bytes`]. Maps to 413, the
    /// same status [`Error::FileTooLarge`] uses for the analogous LSP
    /// position-lookup cap.
    #[error("image too large: {0}")]
    ImageTooLarge(String),

    /// [`crate::session::SessionService::image_blob`]: `path` at `side` is
    /// a Git LFS pointer (`crate::lfs::parse_pointer`), but the real object
    /// couldn't be resolved from any source docs/design.md §2 "画像"'s LFS
    /// section allows — the local `.git/lfs/objects/` store, serpiff's own
    /// disk cache, or (a `pull_request` session only) GitHub's LFS batch
    /// API. Maps to 404 with `code: "lfs_object_unavailable"`
    /// (`crates/server/src/error.rs`), distinguishable on the wire from an
    /// ordinary [`Error::BlobNotFound`] 404 — the web falls back to showing
    /// the pointer's own text diff for this case specifically (a `local_branch`
    /// session, or one whose network attempt also failed/came back missing,
    /// never gets there at all — this error IS the "give up" signal).
    #[error("lfs object unavailable: {0}")]
    LfsObjectUnavailable(String),
}

/// Convenience alias for `Result<T, Error>`.
pub type Result<T> = std::result::Result<T, Error>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_error_message_includes_args_and_stderr() {
        let err = Error::Git {
            args: "status".to_string(),
            stderr: "boom".to_string(),
        };
        let msg = err.to_string();
        assert!(msg.contains("status"), "message was: {msg:?}");
        assert!(msg.contains("boom"), "message was: {msg:?}");
    }

    #[test]
    fn malformed_output_error_includes_command() {
        let err = Error::MalformedOutput {
            command: "cat-file --batch",
            detail: "oops".to_string(),
        };
        let msg = err.to_string();
        assert!(msg.contains("cat-file --batch"), "message was: {msg:?}");
        assert!(msg.contains("oops"), "message was: {msg:?}");
    }

    #[test]
    fn session_already_exists_error_message_for_pull_request() {
        let err = Error::SessionAlreadyExists {
            existing: SessionId(4),
            kind: SessionKind::PullRequest { number: 12 },
        };
        assert_eq!(
            err.to_string(),
            "a session for PR #12 already exists (session 4)"
        );
    }

    #[test]
    fn session_already_exists_error_message_for_local_branch() {
        let err = Error::SessionAlreadyExists {
            existing: SessionId(4),
            kind: SessionKind::LocalBranch {
                name: "feature/x".to_string(),
            },
        };
        assert_eq!(
            err.to_string(),
            r#"a session for branch "feature/x" already exists (session 4)"#
        );
    }
}
