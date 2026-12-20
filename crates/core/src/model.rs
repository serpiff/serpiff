//! Small shared types used by both [`crate::store`] and [`crate::session`],
//! kept in one place to avoid a dependency cycle between the two modules.

use serde::{Deserialize, Serialize};

/// Primary key of a `repos` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct RepoId(pub i64);

/// Primary key of a `sessions` row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct SessionId(pub i64);

/// Primary key of a `claude_chats` row (docs/design.md §59 "1 つのワークツリーで
/// 複数のセッション").
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ChatId(pub i64);

/// Primary key of a `bots` row (docs/design.md §76).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct BotId(pub i64);

/// Primary key of a `standalone_chats` row (docs/design.md §104).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct StandaloneId(pub i64);

/// Who a Claude chat belongs to (docs/design.md §76, §104): a session's worktree,
/// a bot's folder or a standalone chat's folder. Chat ids are unique over all, but the hub keys its
/// chats by owner too, so a session and a bot with the same number never
/// meet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ChatOwner {
    Session(SessionId),
    Bot(BotId),
    /// A chat that belongs to no repository (docs/design.md §104).
    Standalone(StandaloneId),
}

impl ChatOwner {
    /// The session, for an owner that is one.
    pub fn session(self) -> Option<SessionId> {
        match self {
            Self::Session(id) => Some(id),
            Self::Bot(_) | Self::Standalone(_) => None,
        }
    }
}

impl From<SessionId> for ChatOwner {
    fn from(id: SessionId) -> Self {
        Self::Session(id)
    }
}

impl From<BotId> for ChatOwner {
    fn from(id: BotId) -> Self {
        Self::Bot(id)
    }
}

impl From<StandaloneId> for ChatOwner {
    fn from(id: StandaloneId) -> Self {
        Self::Standalone(id)
    }
}

/// What a review session tracks: a GitHub pull request or a local branch.
///
/// Committed history only: a `LocalBranch` session reviews the branch's
/// current commit, never the working tree's uncommitted changes.
///
/// Uses struct variants (`{ number: u64 }`, not a bare `(u64)`) even though
/// each carries a single field: serde's internally-tagged representation
/// (`#[serde(tag = "type")]`) cannot serialize a tuple/newtype variant at
/// all (it errors at runtime, "cannot serialize tagged newtype variant") —
/// only struct variants and unit variants work with an internal tag.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionKind {
    /// A GitHub pull request, by number.
    PullRequest {
        /// The PR number.
        number: u64,
    },
    /// A local branch, by name (as passed to `git rev-parse refs/heads/<name>`).
    LocalBranch {
        /// The branch name.
        name: String,
    },
}

impl std::fmt::Display for SessionKind {
    /// `PR #12` / `branch "feature/x"` — used in
    /// [`crate::error::Error::SessionAlreadyExists`]'s message.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SessionKind::PullRequest { number } => write!(f, "PR #{number}"),
            SessionKind::LocalBranch { name } => write!(f, "branch {name:?}"),
        }
    }
}

impl std::fmt::Display for SessionId {
    /// Just the row id (e.g. `4`), for embedding in messages like "...
    /// (session 4)".
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::fmt::Display for RepoId {
    /// Just the row id (e.g. `4`), for embedding in messages like "...
    /// (repo 4)" ([`crate::error::Error::RepoAlreadyRegistered`]).
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.0)
    }
}

/// Whether serpiff owns a session's worktree lifecycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeMode {
    /// serpiff created the worktree and is responsible for updating its
    /// checked-out commit on refresh and removing it on session deletion.
    Managed,
    /// The worktree path was supplied by the user; serpiff only reads from
    /// it (e.g. to detect staleness) and never mutates it.
    External,
    /// serpiff created the worktree and its branch for the Develop mode
    /// (docs/design.md §59). Like `External`, a refresh never moves it and
    /// it is not in the managed pool (§42); unlike `External`, deleting the
    /// session removes the worktree (and, if pushed, the branch).
    Develop,
}

/// Why a refresh left a managed worktree where it was instead of moving it
/// to the session's head (docs/design.md §27 "managed の worktree の更新").
/// Stored in `sessions.worktree_update_skipped` and reported in
/// `SessionInfo`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeUpdateSkipped {
    /// `git status --porcelain` (untracked files included) was not empty.
    Dirty,
    /// The worktree's HEAD is not the commit serpiff last placed there
    /// (something was committed or checked out in the terminal).
    HeadMoved,
}

/// A PR session's GitHub Viewed-sync bookkeeping state (`sessions.github_sync`
/// column) — see docs/design.md §16 "GitHub 連携".
///
/// The syncer (`serpiff_server::github_sync`) treats these as: `Import`
/// still needs GitHub's current Viewed marks imported into local state
/// before the usual local-to-GitHub reconcile can run; `Pending` needs a
/// reconcile; `Clean` is fully in sync as of the last successful run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GithubSyncState {
    /// A newly created PR session: GitHub's current Viewed marks haven't
    /// been imported into local state yet. Takes priority over `Pending` —
    /// see [`crate::session::SessionService::request_github_sync`].
    Import,
    /// Local Viewed state changed (or the server just started up) since the
    /// last successful reconcile; the syncer owes GitHub an update.
    Pending,
    /// Local and GitHub Viewed state agree as of the last successful
    /// reconcile.
    Clean,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_kind_pull_request_round_trips_as_tagged_json() {
        let kind = SessionKind::PullRequest { number: 42 };
        let json = serde_json::to_string(&kind).expect("serialize");
        assert_eq!(json, r#"{"type":"pull_request","number":42}"#);
        assert_eq!(
            serde_json::from_str::<SessionKind>(&json).expect("deserialize"),
            kind
        );
    }

    #[test]
    fn session_kind_local_branch_round_trips_as_tagged_json() {
        let kind = SessionKind::LocalBranch {
            name: "feature/x".to_string(),
        };
        let json = serde_json::to_string(&kind).expect("serialize");
        assert_eq!(json, r#"{"type":"local_branch","name":"feature/x"}"#);
        assert_eq!(
            serde_json::from_str::<SessionKind>(&json).expect("deserialize"),
            kind
        );
    }

    #[test]
    fn session_kind_display_formats_pull_request_and_local_branch() {
        assert_eq!(
            SessionKind::PullRequest { number: 12 }.to_string(),
            "PR #12"
        );
        assert_eq!(
            SessionKind::LocalBranch {
                name: "feature/x".to_string()
            }
            .to_string(),
            r#"branch "feature/x""#
        );
    }

    #[test]
    fn session_id_display_is_just_the_row_id() {
        assert_eq!(SessionId(4).to_string(), "4");
    }

    #[test]
    fn repo_id_display_is_just_the_row_id() {
        assert_eq!(RepoId(4).to_string(), "4");
    }

    #[test]
    fn github_sync_state_round_trips_as_snake_case_json() {
        for (state, json) in [
            (GithubSyncState::Import, r#""import""#),
            (GithubSyncState::Pending, r#""pending""#),
            (GithubSyncState::Clean, r#""clean""#),
        ] {
            assert_eq!(serde_json::to_string(&state).expect("serialize"), json);
            assert_eq!(
                serde_json::from_str::<GithubSyncState>(json).expect("deserialize"),
                state
            );
        }
    }
}
