//! The Develop mode's worktrees (docs/design.md §59): creating a worktree on
//! a new branch, adopting an existing one, and removing it again.
//!
//! A Develop worktree is a `local_branch` session ([`WorktreeMode::Develop`],
//! `develop = 1`). It is not in the managed pool (§42), a refresh never moves
//! it, and nothing here runs `git clean`.

use super::*;

/// What a Develop worktree is created from (`POST /api/repos/{id}/develop`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DevelopRequest {
    /// A new worktree on a new branch.
    New {
        /// The directory name under `<develop_worktree_root>/<repo name>`.
        name: String,
        /// The new local branch.
        branch: String,
        /// The branch's start point; defaults to the repository's default
        /// branch on `origin`.
        base_ref: Option<String>,
    },
    /// A same-repository pull request's head branch (Issue #1129, docs/design.md §59 "`#<番号>`"):
    /// classified like `New`'s `branch`, but never a new branch (a head that is not at hand is
    /// fetched from `origin`). The server checked that the PR is open and not from a fork.
    PullRequest {
        /// The directory name; defaults to the one made from `head_ref`.
        name: Option<String>,
        /// The PR's head branch.
        head_ref: String,
        /// The PR's base branch name as GitHub reports it (no `origin/`).
        base: String,
    },
    /// An existing worktree of the repository.
    Existing { path: PathBuf },
    /// The repository's own clone (the Develop list's default-branch row,
    /// docs/design.md §59 "既定ブランチの行"): the path is the registered
    /// one, so it is adopted like `Existing`.
    Clone,
}

/// Something to tell the user about a creation or a removal. Sent as
/// `{ "code": "...", ... }` so the web words it in the user's language
/// (docs/design.md §59 "実装で決めたこと").
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum DevelopNote {
    /// The base could not be fetched; the copy at hand was used.
    FetchFailed {
        #[serde(rename = "ref")]
        reference: String,
    },
    /// The branch was kept: it has commits that are not pushed.
    KeptBranch { branch: String },
    /// The branch should have gone but `git branch -D` failed.
    BranchDeleteFailed { branch: String, message: String },
    /// The clone cannot be opened (moved or deleted): the session is gone,
    /// the worktree and the branch were not touched.
    CloneMissing,
    /// The path is not a worktree of the clone any more: not touched.
    NotAWorktree { path: String },
    /// A pull request's branch was at hand and has commits that `origin/<branch>` does not
    /// contain and the other way round, so it was used as it is (docs/design.md §59 "Review の
    /// セッションを Develop へ移す").
    BranchDiverged { branch: String },
}

/// What GitHub says about a pull request session, for moving it to the Develop mode. The server
/// reads it (core makes no network calls except `git fetch`) from GitHub, or from what the session
/// stored when GitHub cannot be reached.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevelopPrFacts {
    /// The head's label: the branch name, or `owner:branch` for a fork's PR.
    pub head_label: String,
    /// Whether the head is in another repository, when GitHub was read; `None` (the stored
    /// state was used): the label's `owner:` says it.
    pub cross_repository: Option<bool>,
    /// Whether the PR is open (not closed, not merged).
    pub open: bool,
}

/// How a session gets to be in the Develop list (`GET /api/sessions/{id}/develop`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DevelopMoveAction {
    /// Already in the list: only open it.
    Open,
    /// An existing worktree is used (an External session, or the branch is checked out in another
    /// worktree): no worktree is made.
    Adopt,
    /// A worktree is made and the session moves into it (the managed slot goes back to the pool).
    Move,
}

/// What moving a session to the Develop mode would do, and what would refuse it (read only).
#[derive(Debug)]
pub struct DevelopMovePlan {
    pub action: DevelopMoveAction,
    /// The branch the Develop worktree has; `None` when refused before it is known.
    pub branch: Option<String>,
    /// The branch's upstream (`origin/<branch>`); `None` when it has none.
    pub upstream: Option<String>,
    /// The worktree that is used instead of making one.
    pub existing_worktree: Option<PathBuf>,
    /// The default `Name` of the new worktree (from the branch).
    pub default_name: String,
    /// Why moving would be refused now (not `path_exists`: that depends on the `Name`).
    pub refusal: Option<Error>,
}

/// Where the Develop worktree of a moved session comes from.
enum MoveTarget {
    /// `develop = 1` already.
    Open { branch: Option<String> },
    /// Use the worktree at `path` (`mode`: External for a session that had a slot).
    Adopt {
        path: PathBuf,
        branch: String,
        /// The session is in the managed pool: it changes to External and its slot goes back.
        from_managed: bool,
    },
    /// Make a worktree on `branch`.
    Create {
        branch: String,
        source: MoveSource,
        /// The session's own slot has the branch checked out: detach it first.
        detach_slot: bool,
    },
}

/// How the branch of a new worktree is made ready.
#[derive(Clone, Copy, PartialEq, Eq)]
enum MoveSource {
    /// A local branch session's own branch (`git worktree add <dest> <branch>`).
    LocalBranch,
    /// A PR's head that exists locally: fast-forwarded to `origin/<head>` when it can be.
    LocalPr,
    /// A PR's head that does not exist locally: `--track -b <head> <dest> origin/<head>`.
    TrackPr,
}

impl MoveTarget {
    fn branch(&self) -> Option<&str> {
        match self {
            MoveTarget::Open { branch } => branch.as_deref(),
            MoveTarget::Adopt { branch, .. } | MoveTarget::Create { branch, .. } => Some(branch),
        }
    }
}

/// The default `Name` of a worktree made for `branch`: every run of characters outside
/// `[A-Za-z0-9._-]` becomes one `-`; leading characters that are not letters or digits and
/// trailing `-` are dropped (docs/design.md §59 "作成").
pub fn default_develop_name(branch: &str) -> String {
    let name = sanitize_develop_name(branch);
    if name.is_empty() {
        "worktree".to_string()
    } else {
        name
    }
}

/// [`default_develop_name`]'s rule without the fallback: what is left of `branch`, which may
/// be empty (a bot's folder name is made the same way, docs/design.md §76).
pub fn sanitize_develop_name(branch: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for c in branch.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            out.push(c);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    let name = out
        .trim_start_matches(|c: char| !c.is_ascii_alphanumeric())
        .trim_end_matches('-');
    name.to_string()
}

/// A created (or adopted) Develop worktree and what happened on the way
/// that the user should be told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DevelopCreated {
    pub record: SessionRecord,
    /// A session row was made (false: an existing session joined the list).
    pub created: bool,
    pub notes: Vec<DevelopNote>,
}

/// What a `Branch` input of the New worktree dialog is (docs/design.md §59 "`Branch` の判定").
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DevelopTargetKind {
    /// Some worktree has the branch checked out: it is adopted.
    Worktree,
    /// A local branch no worktree uses: a worktree is made on it.
    Branch,
    /// Only `origin/<branch>` is at hand: a tracking branch is made.
    RemoteBranch,
    /// Neither: a new branch.
    New,
}

/// The worktree of a [`DevelopTarget`] of kind `worktree`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DevelopTargetWorktree {
    pub path: PathBuf,
    pub display_path: String,
    /// The session of that path in the Develop list, if there is one.
    pub session_id: Option<i64>,
}

/// The answer of [`SessionService::develop_target`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DevelopTarget {
    pub kind: DevelopTargetKind,
    pub branch: String,
    pub worktree: Option<DevelopTargetWorktree>,
}

/// `Branch` → the default worktree name (docs/design.md §59 "作成"; the same as the web's
/// `nameFromBranch` and the CLI's `name_from_branch`): each run of characters outside
/// `[A-Za-z0-9._-]`, `/` included, becomes one `-`; what does not start with a letter or digit is
/// dropped from the front and a `-` so made from the end.
pub fn develop_name_from_branch(branch: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for c in branch.trim().chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            out.push(c);
            in_run = false;
        } else if !in_run {
            out.push('-');
            in_run = true;
        }
    }
    out.trim_start_matches(|c: char| !c.is_ascii_alphanumeric())
        .trim_end_matches('-')
        .to_string()
}

/// How [`SessionService::create_develop_branch`] adds the worktree.
enum BranchAdd {
    /// `git worktree add <dest> <branch>`: the branch is somebody's, never deleted by an undo.
    Existing,
    /// `--track -b <branch> <dest> origin/<branch>`, the branch made at this commit.
    Tracking(Sha),
    /// `--no-track -b <branch> <dest> <base>`, the branch made at this commit.
    New(Sha),
}

/// What removing a Develop session did to the disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DevelopRemoval {
    /// Remove the worktree (and the branch when it is pushed); `force` also
    /// removes one with uncommitted changes.
    Remove { force: bool },
    /// Forget the session only; the worktree and the branch stay (a deleted
    /// repository, docs/design.md §59 "削除").
    Keep,
}

/// Whether `name` is a usable worktree directory name:
/// `[A-Za-z0-9._-]+`, starting with a letter or digit, and not `.`/`..`
/// (docs/design.md §59 "作成").
pub fn is_valid_develop_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Deletes the branch we made at `made_at` (only while its tip is still there, one atomic
/// `update-ref -d`) and the tracking config `--track` wrote for it. Failures are logged.
fn delete_made_branch(git_repo: &Repo, branch: &str, made_at: &Sha) {
    if let Err(e) = git_repo.delete_ref(&format!("refs/heads/{branch}"), made_at.as_ref()) {
        tracing::warn!(error = %e, branch, "develop: could not delete the branch a failed creation left");
        return;
    }
    if let Err(e) = git_repo.remove_branch_config(branch) {
        tracing::warn!(error = %e, branch, "develop: could not remove the config of the branch a failed creation left");
    }
}

impl SessionService {
    /// The directory holding `repo`'s Develop worktrees:
    /// `<develop_worktree_root>/<repo name>`.
    pub fn develop_worktree_dir(&self, repo: &RepoRecord) -> PathBuf {
        self.config.develop_worktree_root.join(&repo.name)
    }

    /// Where a new Develop worktree named `name` of `repo` goes:
    /// `<develop_worktree_root>/<repo name>/<name>`.
    pub fn develop_worktree_path(&self, repo: &RepoRecord, name: &str) -> PathBuf {
        self.develop_worktree_dir(repo).join(name)
    }

    /// Whether the path a new Develop worktree for `branch` would get is already taken
    /// (docs/design.md §59 "作成を裏で進める"): `name`, or the default name made from `branch` when
    /// it is `None` (the rule of `POST` with `pr_number` and no `name`). An invalid `name` is
    /// [`Error::InvalidDevelop`], as `POST` says; a default name that is not valid is not "taken".
    /// A dangling symlink counts, like in [`SessionService::create_develop`].
    pub fn develop_path_exists(
        &self,
        repo_id: RepoId,
        branch: &str,
        name: Option<&str>,
    ) -> Result<bool> {
        let name = match name {
            Some(name) => {
                if !is_valid_develop_name(name) {
                    return Err(Error::InvalidDevelop(format!(
                        "the name {name:?} must be letters, digits, '.', '_' or '-', \
                         starting with a letter or digit"
                    )));
                }
                name.to_string()
            }
            None => {
                let name = develop_name_from_branch(branch);
                if !is_valid_develop_name(&name) {
                    return Ok(false);
                }
                name
            }
        };
        let repo = self.get_repo(repo_id)?;
        Ok(std::fs::symlink_metadata(self.develop_worktree_path(&repo, &name)).is_ok())
    }

    /// The `local_branch` session of `branch` (in Review or in Develop) that makes creating a worktree for it a 409
    /// (`SessionAlreadyExists`, the check of `create_develop`), if there is one.
    pub fn develop_existing_branch_session(
        &self,
        repo_id: RepoId,
        branch: &str,
    ) -> Result<Option<SessionId>> {
        let kind = SessionKind::LocalBranch {
            name: branch.to_string(),
        };
        match self.ensure_session_absent(repo_id, &kind) {
            Err(Error::SessionAlreadyExists { existing, .. }) => Ok(Some(existing)),
            Err(e) => Err(e),
            Ok(()) => Ok(None),
        }
    }

    /// Creates a Develop worktree, or adopts an existing one
    /// (docs/design.md §59 "作成").
    pub fn create_develop(&self, repo_id: RepoId, req: DevelopRequest) -> Result<DevelopCreated> {
        match req {
            DevelopRequest::New {
                name,
                branch,
                base_ref,
            } => self.create_develop_branch(repo_id, Some(&name), &branch, base_ref, None),
            DevelopRequest::PullRequest {
                name,
                head_ref,
                base,
            } => self.create_develop_branch(repo_id, name.as_deref(), &head_ref, None, Some(&base)),
            DevelopRequest::Existing { path } => self.adopt_develop(repo_id, &path),
            DevelopRequest::Clone => {
                let repo = self.get_repo(repo_id)?;
                self.adopt_develop(repo_id, &repo.path)
            }
        }
    }

    /// Classifies `branch` with the refs at hand only (docs/design.md §59 "`Branch` の判定"; no
    /// fetch): a worktree that has it checked out (the same list and exclusions as
    /// [`SessionService::suggest_worktrees`]), a local branch, only `origin/<branch>`, or nothing.
    pub fn develop_target(&self, repo_id: RepoId, branch: &str) -> Result<DevelopTarget> {
        let repo = self.get_repo(repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        self.develop_target_in(&repo, &git_repo, branch)
    }

    fn develop_target_in(
        &self,
        repo: &RepoRecord,
        git_repo: &Repo,
        branch: &str,
    ) -> Result<DevelopTarget> {
        if !git_repo.is_valid_branch_name(branch) {
            return Err(Error::InvalidDevelop(format!(
                "{branch:?} is not a valid branch name"
            )));
        }
        let make = |kind, worktree| DevelopTarget {
            kind,
            branch: branch.to_string(),
            worktree,
        };
        let found = self
            .suggest_worktrees_in(repo, git_repo)?
            .into_iter()
            .find(|w| w.branch.as_deref() == Some(branch));
        if let Some(w) = found {
            let want = crate::resolve::canon(&w.path);
            let session_id = self
                .store
                .list_sessions_for_repo(repo.id)?
                .into_iter()
                .filter(|s| {
                    s.develop
                        && !s.worktree_path.as_os_str().is_empty()
                        && crate::resolve::canon(&s.worktree_path) == want
                })
                .max_by(|a, b| (&a.last_opened_at, a.id.0).cmp(&(&b.last_opened_at, b.id.0)))
                .map(|s| s.id.0);
            return Ok(make(
                DevelopTargetKind::Worktree,
                Some(DevelopTargetWorktree {
                    path: w.path,
                    display_path: w.display_path,
                    session_id,
                }),
            ));
        }
        if git_repo.local_branch_exists(branch) {
            return Ok(make(DevelopTargetKind::Branch, None));
        }
        if git_repo.origin_branch_exists(branch) {
            return Ok(make(DevelopTargetKind::RemoteBranch, None));
        }
        Ok(make(DevelopTargetKind::New, None))
    }

    /// `New` and `PullRequest`: classifies `branch` ([`SessionService::develop_target`]) and
    /// adopts the worktree that has it, or creates one (docs/design.md §59 "`Branch` の判定").
    /// `pr_base` is the base of a pull request's head (`None`: not a PR, so `branch` may also be
    /// a new branch). `name` and `base_ref` are ignored when a worktree is adopted; `base_ref` is
    /// only for a new branch.
    fn create_develop_branch(
        &self,
        repo_id: RepoId,
        name: Option<&str>,
        branch: &str,
        base_ref: Option<String>,
        pr_base: Option<&str>,
    ) -> Result<DevelopCreated> {
        let repo = self.get_repo(repo_id)?;
        if let Some(message) = crate::config::develop_root_conflict(&self.config) {
            return Err(Error::DevelopRootConflict(message));
        }
        let git_repo = open_registered_clone(&repo.path)?;
        let target = self.develop_target_in(&repo, &git_repo, branch)?;
        if let Some(worktree) = &target.worktree {
            return self.adopt_develop(repo_id, &worktree.path);
        }
        let name = match name {
            Some(name) => name.to_string(),
            None => develop_name_from_branch(branch),
        };
        if !is_valid_develop_name(&name) {
            return Err(Error::InvalidDevelop(format!(
                "the name {name:?} must be letters, digits, '.', '_' or '-', \
                 starting with a letter or digit"
            )));
        }
        let dest = self.develop_worktree_path(&repo, &name);
        // `symlink_metadata`: a dangling symlink there is also "in the way".
        if std::fs::symlink_metadata(&dest).is_ok() {
            return Err(Error::DevelopPathExists(dest));
        }
        let kind = SessionKind::LocalBranch {
            name: branch.to_string(),
        };
        self.ensure_session_absent(repo_id, &kind)?;

        // Only a new branch has a say in its base (docs/design.md §59).
        let base_ref = match (pr_base, target.kind) {
            (Some(base), _) => format!("origin/{base}"),
            (None, DevelopTargetKind::New) => match base_ref.filter(|b| !b.is_empty()) {
                Some(base) => base,
                None => default_base_ref(git_repo.path()).ref_name,
            },
            (None, _) => default_base_ref(git_repo.path()).ref_name,
        };
        // Never an option of `git fetch` / `git worktree add`.
        // The remote branch goes to `git fetch` as a refspec: `origin/+main:refs/heads/foo` would
        // overwrite a local branch. A real branch name has none of `:` `^` `~` `*` `?` `[` or
        // a space, and a leading `+` or `-` is refused too.
        if base_ref.starts_with('-')
            || base_ref
                .strip_prefix("origin/")
                .is_some_and(|b| b.starts_with(['-', '+']) || !git_repo.is_valid_branch_name(b))
        {
            return Err(Error::InvalidDevelop(format!(
                "{base_ref:?} is not a valid base"
            )));
        }
        let mut notes = Vec::new();
        // The newest main to start from. A failure (offline) is not fatal:
        // the ref at hand is used.
        if let Some(remote_branch) = base_ref.strip_prefix("origin/") {
            match git_repo.fetch_origin_branch(remote_branch) {
                Ok(()) => self.record_base_fetched(repo_id, &base_ref),
                Err(e) => {
                    if git_repo.has_origin_refs() {
                        tracing::warn!(error = %e, base_ref, "develop: failed to fetch the base; using the local ref");
                    } else {
                        // Nothing on `origin` yet (docs/design.md §79): it cannot be fetched.
                        tracing::debug!(error = %e, base_ref, "develop: failed to fetch the base; using the local ref");
                    }
                    notes.push(DevelopNote::FetchFailed {
                        reference: base_ref.clone(),
                    });
                }
            }
        }

        // The base must be a commit (the merge base is taken against it), and is the start point of a
        // new branch, so it is never read as an option and the error is a 400.
        let base_sha = match git_repo.rev_parse(&base_ref) {
            Ok(sha) => sha,
            // A repository without commits has nothing to branch from (docs/design.md §79);
            // "ref not found" would blame the base.
            Err(Error::RefNotFound(_))
                if git_repo
                    .worktree_head_or_unborn(git_repo.path())
                    .is_ok_and(|head| head.is_empty_tree()) =>
            {
                return Err(Error::ChangesUnavailable {
                    code: "unborn_head",
                    message: UNBORN_REPO_MESSAGE.to_string(),
                });
            }
            Err(e) => return Err(e),
        };
        let add = match target.kind {
            DevelopTargetKind::Branch => BranchAdd::Existing,
            DevelopTargetKind::RemoteBranch | DevelopTargetKind::New if pr_base.is_some() => {
                // A pull request's head: the branch itself, fetched when it is not at hand.
                match git_repo.fetch_origin_branch(branch) {
                    Ok(()) => {}
                    Err(e) if target.kind == DevelopTargetKind::New => {
                        return Err(Error::DevelopFetchFailed {
                            branch: branch.to_string(),
                            message: e.to_string(),
                        });
                    }
                    Err(e) => {
                        tracing::warn!(error = %e, branch, "develop: failed to fetch the branch; using the ref at hand");
                        notes.push(DevelopNote::FetchFailed {
                            reference: format!("origin/{branch}"),
                        });
                    }
                }
                BranchAdd::Tracking(git_repo.rev_parse(&format!("refs/remotes/origin/{branch}"))?)
            }
            DevelopTargetKind::RemoteBranch => {
                if let Err(e) = git_repo.fetch_origin_branch(branch) {
                    tracing::warn!(error = %e, branch, "develop: failed to fetch the branch; using the ref at hand");
                    notes.push(DevelopNote::FetchFailed {
                        reference: format!("origin/{branch}"),
                    });
                }
                BranchAdd::Tracking(git_repo.rev_parse(&format!("refs/remotes/origin/{branch}"))?)
            }
            DevelopTargetKind::New => BranchAdd::New(base_sha),
            DevelopTargetKind::Worktree => unreachable!("adopted above"),
        };

        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let added = match &add {
            BranchAdd::Existing => git_repo.worktree_add_existing_branch(&dest, branch),
            BranchAdd::Tracking(_) => git_repo.worktree_add_tracking_branch(
                &dest,
                branch,
                &format!("refs/remotes/origin/{branch}"),
            ),
            BranchAdd::New(sha) => git_repo.worktree_add_new_branch(&dest, branch, sha.as_ref()),
        };
        let made_at = match &add {
            BranchAdd::Existing => None,
            BranchAdd::Tracking(sha) | BranchAdd::New(sha) => Some(sha),
        };
        if let Err(e) = added {
            return Err(self.classify_failed_add(&git_repo, &dest, branch, made_at, e));
        }

        let inserted = (|| -> Result<SessionId> {
            let head = git_repo.branch_sha(branch)?;
            let merge_base = git_repo.merge_base(&base_ref, head.as_ref())?;
            let new = NewSession {
                repo_id,
                kind,
                title: None,
                base_ref: base_ref.clone(),
                head_sha: head,
                merge_base_sha: merge_base,
                worktree_path: dest.clone(),
                worktree_mode: WorktreeMode::Develop,
            };
            // A branch that was there before is not ours to delete with the worktree, nor is the
            // repository's default branch.
            let unowned = made_at.is_none()
                && (default_base_ref(git_repo.path())
                    .ref_name
                    .strip_prefix("origin/")
                    == Some(branch));
            if unowned {
                self.store.insert_session_unowned_branch(&new)
            } else {
                self.store.insert_session(&new)
            }
        })();
        match inserted {
            Ok(id) => Ok(DevelopCreated {
                record: self.get_session(id)?,
                created: true,
                notes,
            }),
            Err(e) => {
                // Nothing of ours is in the worktree yet: take it back. The branch goes only when
                // we made it, and only while its tip is still where we made it.
                if let Err(undo) = git_repo.worktree_remove_checked(&dest, true) {
                    tracing::warn!(error = %undo, "develop: could not undo the worktree after a failed creation");
                } else if let Some(sha) = made_at {
                    delete_made_branch(&git_repo, branch, sha);
                }
                Err(e)
            }
        }
    }

    /// What a failed `git worktree add -b` means: a directory or a branch
    /// that appeared meanwhile (another creation, 409), else the git error.
    /// git leaves the new branch behind when it fails after creating it (a
    /// parent directory it cannot write to, say); a branch no worktree uses
    /// is ours and is deleted — but only when its tip is still `base_sha`, the
    /// commit it was created at, and with that as the expected old value of
    /// the ref (one atomic `update-ref -d`): a branch of the same name that
    /// somebody made between the check and the add holds other commits, and
    /// stays (409).
    pub(super) fn classify_failed_add(
        &self,
        git_repo: &Repo,
        dest: &Path,
        branch: &str,
        base_sha: Option<&Sha>,
        err: Error,
    ) -> Error {
        if std::fs::symlink_metadata(dest).is_ok() {
            return Error::DevelopPathExists(dest.to_path_buf());
        }
        if !git_repo.local_branch_exists(branch) {
            return err;
        }
        let in_use = git_repo
            .worktree_list()
            .map(|list| list.iter().any(|w| w.branch.as_deref() == Some(branch)))
            .unwrap_or(true);
        if in_use {
            return Error::DevelopBranchExists(branch.to_string());
        }
        // `None`: the branch was there before (an existing branch's worktree): never ours, never
        // deleted, and git's own error is the answer.
        let Some(base_sha) = base_sha else {
            return err;
        };
        if git_repo
            .branch_sha(branch)
            .is_ok_and(|tip| &tip != base_sha)
        {
            return Error::DevelopBranchExists(branch.to_string());
        }
        delete_made_branch(git_repo, branch, base_sha);
        err
    }

    /// The session of this repository whose worktree is `path` (the most
    /// recently opened one; docs/design.md §32 "探し方" 1.).
    pub fn develop_existing_session(
        &self,
        repo_id: RepoId,
        path: &Path,
    ) -> Result<Option<SessionRecord>> {
        let toplevel = crate::resolve::canon(path);
        Ok(self
            .store
            .list_sessions_for_repo(repo_id)?
            .into_iter()
            .filter(|s| {
                !s.worktree_path.as_os_str().is_empty()
                    && crate::resolve::canon(&s.worktree_path) == toplevel
            })
            .max_by(|a, b| (&a.last_opened_at, a.id.0).cmp(&(&b.last_opened_at, b.id.0))))
    }

    /// The session of `repo`'s own clone that is in the Develop list (the default-branch row's,
    /// docs/design.md §59), found with the same path normalisation as adoption, so a path written
    /// through a symlink is the same one. `None` when there is none.
    pub fn clone_develop_session_id(&self, repo: &RepoRecord) -> Option<SessionId> {
        let want = crate::resolve::canon(&repo.path);
        let sessions = self.store.list_sessions_for_repo(repo.id).ok()?;
        sessions
            .into_iter()
            .filter(|s| {
                s.develop
                    && !s.worktree_path.as_os_str().is_empty()
                    && crate::resolve::canon(&s.worktree_path) == want
            })
            .max_by(|a, b| (&a.last_opened_at, a.id.0).cmp(&(&b.last_opened_at, b.id.0)))
            .map(|s| s.id)
    }

    /// Orders the worktree cards of `repo_id` (docs/design.md §59 "カードと並べ替え"): the
    /// store's [`Store::set_develop_session_order`] with the default-branch row's session
    /// ([`Self::clone_develop_session_id`]) left out.
    pub fn set_develop_session_order(&self, repo_id: RepoId, ids: &[SessionId]) -> Result<()> {
        let repo = self.get_repo(repo_id)?;
        let clone = self.clone_develop_session_id(&repo);
        self.store.set_develop_session_order(repo_id, ids, clone)
    }

    /// `Existing`: the session of the worktree at `path` becomes a Develop
    /// one; without one an External `local_branch` session is created
    /// (docs/design.md §59 "取り込み"). A Managed session (it is refreshed,
    /// handed back to the pool and cleaned with `git clean -ffdx`) and a
    /// detached HEAD are refused, with `managed_worktree` / `detached_head`.
    fn adopt_develop(&self, repo_id: RepoId, path: &Path) -> Result<DevelopCreated> {
        let repo = self.get_repo(repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        validate_external_worktree(&git_repo, path)?;
        let toplevel = crate::resolve::canon(path);

        let existing = self.develop_existing_session(repo_id, path)?;
        if existing
            .as_ref()
            .is_some_and(|s| s.worktree_mode == WorktreeMode::Managed)
        {
            return Err(Error::DevelopAdopt {
                code: "managed_worktree",
                message: "this worktree belongs to a review session's managed pool; it is \
                          cleaned and reused, so it cannot be a Develop worktree"
                    .to_string(),
            });
        }
        let branch = checked_out_branch(&git_repo.worktree_list()?, &toplevel)?;
        if let Some(session) = existing {
            if !session.develop {
                self.store.set_session_develop(session.id, true)?;
            }
            return Ok(DevelopCreated {
                record: self.get_session(session.id)?,
                created: false,
                notes: Vec::new(),
            });
        }
        // A branch without commits and a base that is not in the clone are allowed here
        // (docs/design.md §79).
        let (record, _) = self.create_session_inner(
            CreateSession {
                repo_id,
                kind: SessionKind::LocalBranch { name: branch },
                title: None,
                base_ref: None,
                external_worktree: Some(path.to_path_buf()),
            },
            None,
            None,
            true,
        )?;
        self.store.set_session_develop(record.id, true)?;
        Ok(DevelopCreated {
            record: self.get_session(record.id)?,
            created: true,
            notes: Vec::new(),
        })
    }

    /// Fails with [`Error::WorktreeDirty`] / [`Error::DetachedCommits`] when
    /// `id` is a Develop worktree that `git worktree remove` would refuse
    /// (or that would lose commits only a detached HEAD holds), so the
    /// server can answer 409 before it stops the terminal and the Claude
    /// process. Anything else passes.
    pub fn check_develop_removable(&self, id: SessionId, force: bool) -> Result<()> {
        let session = self.get_session(id)?;
        if session.worktree_mode != WorktreeMode::Develop || !session.worktree_path.exists() {
            return Ok(());
        }
        let repo = self.get_repo(session.repo_id)?;
        // A clone that cannot be opened is dealt with by the removal itself.
        let Ok(git_repo) = open_registered_clone(&repo.path) else {
            return Ok(());
        };
        // Locked: not even `--force` removes it (git wants `-f -f`): unlock first.
        if git_repo.worktree_is_locked(&session.worktree_path) {
            return Err(Error::WorktreeLocked(session.worktree_path));
        }
        if force {
            return Ok(());
        }
        match git_repo.worktree_remove_blocker(&session.worktree_path) {
            Ok(Some(blocker)) => Err(blocker),
            _ => Ok(()),
        }
    }

    /// The branch serpiff made for a Develop session's worktree: the name kept at creation (so a
    /// promotion to a pull request, or a head renamed on GitHub, changes nothing). `None` for a
    /// worktree made on a branch that was already there and the default branch.
    fn develop_branch_of(&self, session: &SessionRecord) -> Result<Option<String>> {
        self.store.get_develop_branch(session.id)
    }

    /// Removes a [`WorktreeMode::Develop`] session's worktree and, when all
    /// of its commits are pushed (or in the base), its branch
    /// (docs/design.md §59 "削除"). Returns the notes for the user. Run with
    /// the session's lock held by [`SessionService::delete_session_with`].
    /// A clone that cannot be opened, or a path that is not a worktree of it
    /// any more, is told in a note and left alone: the session still goes.
    pub(super) fn remove_develop_worktree(
        &self,
        session: &SessionRecord,
        force: bool,
    ) -> Result<Vec<DevelopNote>> {
        let mut notes = Vec::new();
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = match open_registered_clone(&repo.path) {
            Ok(r) => r,
            Err(Error::CloneMissing(_) | Error::NotARepo(_)) => {
                notes.push(DevelopNote::CloneMissing);
                return Ok(notes);
            }
            Err(e) => return Err(e),
        };
        let path = &session.worktree_path;
        if path.as_os_str().is_empty() {
            return Ok(notes);
        }
        if std::fs::symlink_metadata(path).is_ok() {
            let registered = git_repo
                .worktree_list()?
                .iter()
                .any(|w| crate::resolve::canon(&w.path) == crate::resolve::canon(path));
            if !registered {
                notes.push(DevelopNote::NotAWorktree {
                    path: path.display().to_string(),
                });
                return Ok(notes);
            }
            if git_repo.worktree_is_locked(path) {
                return Err(Error::WorktreeLocked(path.clone()));
            }
            git_repo.worktree_remove_checked(path, force)?;
        } else {
            // Already gone by hand: drop the registration (that one only,
            // never `git worktree prune`, which would also touch others).
            git_repo.remove_worktree_registration(path)?;
        }
        if let Some(name) = self.develop_branch_of(session)? {
            if git_repo.branch_is_pushed(&name, &session.base_ref) {
                if let Err(e) = git_repo.delete_branch_force(&name) {
                    tracing::warn!(error = %e, branch = name, "develop: could not delete the branch");
                    notes.push(DevelopNote::BranchDeleteFailed {
                        branch: name,
                        message: e.to_string(),
                    });
                }
            } else {
                notes.push(DevelopNote::KeptBranch { branch: name });
            }
        }
        Ok(notes)
    }
}

// Moving a Review session to the Develop mode (docs/design.md §59 "Review のセッションを Develop へ
// 移す").

/// The branch checked out in the worktree at `path`, from `git worktree list`: `detached_head`
/// when its HEAD is detached, [`Error::InvalidExternalWorktree`] when it is not listed.
fn checked_out_branch(worktrees: &[crate::git::WorktreeEntry], path: &Path) -> Result<String> {
    let toplevel = crate::resolve::canon(path);
    let entry = worktrees
        .iter()
        .find(|w| crate::resolve::canon(&w.path) == toplevel)
        .ok_or_else(|| Error::InvalidExternalWorktree {
            path: path.to_path_buf(),
            reason: "not a worktree of this repository".to_string(),
        })?;
    entry.branch.clone().ok_or_else(|| Error::DevelopAdopt {
        code: "detached_head",
        message: "its HEAD is detached (check out a branch first)".to_string(),
    })
}

impl SessionService {
    /// What moving session `id` to the Develop mode would do, without changing anything. `pr` is
    /// required for a pull request session.
    pub fn develop_move_plan(
        &self,
        id: SessionId,
        pr: Option<&DevelopPrFacts>,
    ) -> Result<DevelopMovePlan> {
        let session = self.get_session(id)?;
        let git_repo = open_registered_clone(&self.get_repo(session.repo_id)?.path)?;
        match self.move_target(&session, &git_repo, pr) {
            Ok(target) => {
                let refusal = self.move_refusal(&session, &git_repo, &target).err();
                let branch = target.branch().map(str::to_string);
                let upstream_of =
                    |b: &Option<String>| b.as_deref().and_then(|b| git_repo.branch_upstream(b));
                let (action, upstream, existing_worktree) = match &target {
                    MoveTarget::Open { .. } => {
                        (DevelopMoveAction::Open, upstream_of(&branch), None)
                    }
                    MoveTarget::Adopt { path, .. } => (
                        DevelopMoveAction::Adopt,
                        upstream_of(&branch),
                        Some(path.clone()),
                    ),
                    MoveTarget::Create { source, .. } => (
                        DevelopMoveAction::Move,
                        if *source == MoveSource::TrackPr {
                            branch.as_ref().map(|b| format!("origin/{b}"))
                        } else {
                            upstream_of(&branch)
                        },
                        None,
                    ),
                };
                Ok(DevelopMovePlan {
                    action,
                    default_name: branch
                        .as_deref()
                        .map(default_develop_name)
                        .unwrap_or_default(),
                    branch,
                    upstream,
                    existing_worktree,
                    refusal,
                })
            }
            Err(e) => {
                let branch = match &session.kind {
                    SessionKind::LocalBranch { name } => Some(name.clone()),
                    SessionKind::PullRequest { .. } => None,
                };
                Ok(DevelopMovePlan {
                    action: if session.worktree_mode == WorktreeMode::Managed {
                        DevelopMoveAction::Move
                    } else {
                        DevelopMoveAction::Adopt
                    },
                    default_name: branch
                        .as_deref()
                        .map(default_develop_name)
                        .unwrap_or_default(),
                    branch,
                    upstream: None,
                    existing_worktree: None,
                    refusal: Some(e),
                })
            }
        }
    }

    /// Fails with the reason when moving session `id` to the Develop mode is refused, `name` (the
    /// directory name of a new worktree) included: a bad name and a directory in the way (the
    /// server asks before it stops the terminal and the Claude chats, like
    /// [`SessionService::check_develop_removable`]).
    pub fn check_move_to_develop(
        &self,
        id: SessionId,
        name: Option<&str>,
        pr: Option<&DevelopPrFacts>,
    ) -> Result<()> {
        let session = self.get_session(id)?;
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        let target = self.move_target(&session, &git_repo, pr)?;
        self.move_refusal(&session, &git_repo, &target)?;
        self.move_dest(&repo, &target, name).map(|_| ())
    }

    /// Whether moving `id` to the Develop mode changes the session's cwd (the server stops the
    /// terminal, the chats and the setup script only then).
    pub fn move_to_develop_changes_cwd(&self, id: SessionId) -> Result<bool> {
        let session = self.get_session(id)?;
        Ok(!session.develop && session.worktree_mode == WorktreeMode::Managed)
    }

    /// Moves session `id` to the Develop mode: the same row (Viewed marks, drafts, comments) gets
    /// a Develop worktree, and its managed slot goes back to the pool. `name` is the directory
    /// name of a new worktree. `pr` is required for a pull request session.
    pub fn move_to_develop(
        &self,
        id: SessionId,
        name: Option<&str>,
        pr: Option<&DevelopPrFacts>,
    ) -> Result<DevelopCreated> {
        // The network comes before the session's lock, which others wait on.
        let prefetch = {
            let session = self.get_session(id)?;
            let git_repo = open_registered_clone(&self.get_repo(session.repo_id)?.path)?;
            match self.move_target(&session, &git_repo, pr) {
                Ok(MoveTarget::Create { branch, source, .. })
                    if source != MoveSource::LocalBranch =>
                {
                    let fetched = fetch_pr_head(&git_repo, &branch);
                    Some((branch, fetched))
                }
                _ => None,
            }
        };
        let lock = self.session_lock(id);
        let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let session = self.get_session(id)?;
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        let target = self.move_target(&session, &git_repo, pr)?;
        self.move_refusal(&session, &git_repo, &target)?;
        let dest = self.move_dest(&repo, &target, name)?;
        match target {
            MoveTarget::Open { .. } => Ok(DevelopCreated {
                record: session,
                created: false,
                notes: Vec::new(),
            }),
            MoveTarget::Adopt {
                path,
                branch,
                from_managed,
            } => {
                if from_managed {
                    self.store.move_session_to_develop(
                        id,
                        &path,
                        WorktreeMode::External,
                        &branch,
                    )?;
                } else {
                    self.store.set_session_develop(id, true)?;
                }
                Ok(DevelopCreated {
                    record: self.get_session(id)?,
                    created: false,
                    notes: Vec::new(),
                })
            }
            MoveTarget::Create {
                branch,
                source,
                detach_slot,
            } => {
                let dest = dest.expect("a new worktree has a destination");
                let fetched = if source == MoveSource::LocalBranch {
                    None
                } else {
                    Some(match prefetch {
                        Some((b, fetched)) if b == branch => fetched,
                        _ => fetch_pr_head(&git_repo, &branch),
                    })
                };
                if detach_slot {
                    // The session's own slot has the branch checked out (`git switch` in its
                    // terminal): free it, at the commit it is on. It is unchanged (checked above).
                    let head = git_repo.worktree_head(&session.worktree_path)?;
                    git_repo.worktree_checkout_detached(&session.worktree_path, &head)?;
                }
                let mut notes = Vec::new();
                // The slot goes back onto the branch it was detached from when the move fails.
                let restore_slot = |git_repo: &Repo| {
                    if detach_slot
                        && let Err(e) =
                            git_repo.worktree_switch_branch(&session.worktree_path, &branch)
                    {
                        tracing::warn!(error = %e, branch, "develop: could not put the slot back on its branch after a failed move");
                    }
                };
                let made_branch = match self
                    .add_move_worktree(&git_repo, &branch, source, &dest, fetched, &mut notes)
                {
                    Ok(made) => made,
                    Err(e) => {
                        restore_slot(&git_repo);
                        return Err(e);
                    }
                };
                if let Err(e) =
                    self.store
                        .move_session_to_develop(id, &dest, WorktreeMode::Develop, &branch)
                {
                    // Nothing of ours is in the worktree yet: take it back.
                    if let Err(undo) = git_repo.worktree_remove_checked(&dest, true) {
                        tracing::warn!(error = %undo, "develop: could not undo the worktree after a failed move");
                    } else if made_branch && let Err(undo) = git_repo.delete_branch_force(&branch) {
                        tracing::warn!(error = %undo, "develop: could not undo the branch after a failed move");
                    }
                    restore_slot(&git_repo);
                    return Err(e);
                }
                Ok(DevelopCreated {
                    record: self.get_session(id)?,
                    created: false,
                    notes,
                })
            }
        }
    }

    /// Where a new worktree goes: `None` unless `target` makes one. A bad `name` is a 400 and a
    /// directory in the way a 409 `path_exists`.
    fn move_dest(
        &self,
        repo: &RepoRecord,
        target: &MoveTarget,
        name: Option<&str>,
    ) -> Result<Option<PathBuf>> {
        let MoveTarget::Create { branch, .. } = target else {
            return Ok(None);
        };
        let name = match name.filter(|n| !n.is_empty()) {
            Some(name) => {
                if !is_valid_develop_name(name) {
                    return Err(Error::InvalidDevelop(format!(
                        "the name {name:?} must be letters, digits, '.', '_' or '-', \
                         starting with a letter or digit"
                    )));
                }
                name.to_string()
            }
            None => default_develop_name(branch),
        };
        let dest = self.develop_worktree_path(repo, &name);
        // `symlink_metadata`: a dangling symlink there is also "in the way".
        if std::fs::symlink_metadata(&dest).is_ok() {
            return Err(Error::DevelopPathExists(dest));
        }
        Ok(Some(dest))
    }

    /// A session other than `session` that already has the worktree at `path` (the registered
    /// clone's default-branch row, an adopted worktree): two sessions of one worktree would
    /// split its Viewed marks.
    fn ensure_no_other_session_at(&self, session: &SessionRecord, path: &Path) -> Result<()> {
        let want = crate::resolve::canon(path);
        let other = self
            .store
            .list_sessions_for_repo(session.repo_id)?
            .into_iter()
            .find(|s| {
                // Only a second row of the Develop list matters; an old Review session of the
                // same path is let through (like `adopt_develop`).
                s.id != session.id
                    && (s.develop || s.worktree_mode == WorktreeMode::Develop)
                    && !s.worktree_path.as_os_str().is_empty()
                    && crate::resolve::canon(&s.worktree_path) == want
            });
        match other {
            Some(other) => Err(Error::SessionAlreadyExists {
                existing: other.id,
                kind: other.kind,
            }),
            None => Ok(()),
        }
    }

    /// Which branch and worktree the session gets in the Develop mode, or why it is refused
    /// (`fork_pr`, `pr_not_open`, `detached_head`, ...).
    fn move_target(
        &self,
        session: &SessionRecord,
        git_repo: &Repo,
        pr: Option<&DevelopPrFacts>,
    ) -> Result<MoveTarget> {
        let worktrees = git_repo.worktree_list()?;
        if session.develop {
            // The branch serpiff made, else the one the worktree has (an adopted session).
            let branch = match self.develop_branch_of(session)? {
                Some(b) => Some(b),
                None => checked_out_branch(&worktrees, &session.worktree_path).ok(),
            };
            return Ok(MoveTarget::Open { branch });
        }
        if session.worktree_mode != WorktreeMode::Managed {
            // External (or a Develop-mode row that is not listed): use its worktree.
            let branch = checked_out_branch(&worktrees, &session.worktree_path)?;
            self.ensure_no_other_session_at(session, &session.worktree_path)?;
            return Ok(MoveTarget::Adopt {
                path: session.worktree_path.clone(),
                branch,
                from_managed: false,
            });
        }

        // Managed: the branch comes from the session.
        let (branch, is_pr) = match &session.kind {
            SessionKind::LocalBranch { name } => (name.clone(), false),
            SessionKind::PullRequest { .. } => {
                let pr = pr.ok_or_else(|| {
                    Error::InvalidDevelop("the pull request's head is not known".to_string())
                })?;
                // What GitHub says when it was read; else the label (`owner:branch`).
                let fork = pr
                    .cross_repository
                    .unwrap_or_else(|| pr.head_label.contains(':'));
                if fork {
                    return Err(Error::DevelopAdopt {
                        code: "fork_pr",
                        message: format!(
                            "the pull request's head is {:?}, in a fork: a push would go to \
                             the fork",
                            pr.head_label
                        ),
                    });
                }
                if !pr.open {
                    return Err(Error::DevelopConflict {
                        code: "pr_not_open",
                        message: "the pull request is not open".to_string(),
                        path: None,
                        existing: None,
                    });
                }
                (pr.head_label.clone(), true)
            }
        };
        if !git_repo.is_valid_branch_name(&branch) {
            return Err(Error::InvalidDevelop(format!(
                "{branch:?} is not a valid branch name"
            )));
        }
        if is_pr {
            // The branch's own session would be a second one for it.
            // Told apart from the worktree's own session (`session_already_exists`): this one may be
            // a Review session (`develop = 0`), which the web opens in the Review mode.
            let own = SessionKind::LocalBranch {
                name: branch.clone(),
            };
            if let Some(existing) = self.store.find_session_by_kind(session.repo_id, &own)? {
                return Err(Error::DevelopConflict {
                    code: "branch_session_exists",
                    message: format!("a session for the branch {branch:?} already exists"),
                    path: None,
                    existing: Some(existing.id),
                });
            }
        }
        // The pool's slots are cleaned with `git clean -ffdx` when they are used again: they are
        // never a worktree to keep. The session's own slot with the branch checked out is freed
        // (detached) before the new worktree takes the branch; another session's slot with it is
        // a clash.
        let slots: Vec<PathBuf> = self
            .store
            .list_managed_slots(session.repo_id)?
            .iter()
            .map(|slot| crate::resolve::canon(&slot.path))
            .collect();
        let own = crate::resolve::canon(&session.worktree_path);
        let mut detach_slot = false;
        for w in worktrees.iter().filter(|w| {
            w.branch.as_deref() == Some(branch.as_str()) && !w.prunable && w.path.exists()
        }) {
            let at = crate::resolve::canon(&w.path);
            if !session.worktree_path.as_os_str().is_empty() && at == own {
                detach_slot = true;
            } else if slots.contains(&at) {
                return Err(Error::DevelopConflict {
                    code: "branch_in_slot",
                    message: format!(
                        "the branch {branch:?} is checked out in another session's worktree \
                         ({}); switch it to something else there first",
                        w.path.display()
                    ),
                    path: Some(w.path.clone()),
                    existing: None,
                });
            } else {
                self.ensure_no_other_session_at(session, &w.path)?;
                return Ok(MoveTarget::Adopt {
                    path: w.path.clone(),
                    branch,
                    from_managed: true,
                });
            }
        }
        let source = if !is_pr {
            if !git_repo.local_branch_exists(&branch) {
                return Err(Error::RefNotFound(branch));
            }
            MoveSource::LocalBranch
        } else if git_repo.local_branch_exists(&branch) {
            MoveSource::LocalPr
        } else {
            MoveSource::TrackPr
        };
        Ok(MoveTarget::Create {
            branch,
            source,
            detach_slot,
        })
    }

    /// The refusals that depend on the disk rather than on the branch: a new worktree needs a
    /// usable root, and a managed slot with work in it must not go back to the pool (it is cleaned
    /// with `git clean -ffdx` for the next owner).
    fn move_refusal(
        &self,
        session: &SessionRecord,
        git_repo: &Repo,
        target: &MoveTarget,
    ) -> Result<()> {
        if matches!(target, MoveTarget::Create { .. })
            && let Some(message) = crate::config::develop_root_conflict(&self.config)
        {
            return Err(Error::DevelopRootConflict(message));
        }
        if session.worktree_mode == WorktreeMode::Managed
            && !session.develop
            && !session.worktree_path.as_os_str().is_empty()
            && session.worktree_path.exists()
        {
            let path = &session.worktree_path;
            // The same judgement as a refresh that leaves the slot alone (§27).
            if git_repo.worktree_is_dirty(path)? {
                return Err(Error::WorktreeDirty(path.clone()));
            }
            if git_repo.worktree_head(path)? != self.store.get_worktree_sync(session.id)?.placed_sha
            {
                return Err(Error::DevelopConflict {
                    code: "head_moved",
                    message: "the worktree's HEAD is not the commit serpiff placed there; \
                              commit or stash the work first"
                        .to_string(),
                    path: None,
                    existing: None,
                });
            }
        }
        Ok(())
    }

    /// Makes the worktree of a moved session. `fetched` is the result of fetching the PR's head
    /// (`None` for a branch session). Returns whether a new local branch was made.
    fn add_move_worktree(
        &self,
        git_repo: &Repo,
        branch: &str,
        source: MoveSource,
        dest: &Path,
        fetched: Option<Result<()>>,
        notes: &mut Vec<DevelopNote>,
    ) -> Result<bool> {
        let remote_ref = format!("refs/remotes/origin/{branch}");
        let mut fetch_error = None;
        if let Some(Err(e)) = fetched {
            tracing::warn!(error = %e, branch, "develop: failed to fetch the pull request's head; using what is at hand");
            notes.push(DevelopNote::FetchFailed {
                reference: format!("origin/{branch}"),
            });
            fetch_error = Some(e);
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        match source {
            MoveSource::LocalBranch | MoveSource::LocalPr => {
                if source == MoveSource::LocalPr
                    && let Ok(remote) = git_repo.rev_parse(&remote_ref)
                {
                    let local = git_repo.branch_sha(branch)?;
                    if local != remote {
                        if git_repo.is_ancestor(&local, &remote) {
                            // Only if nobody moved it meanwhile.
                            if let Err(e) = git_repo.update_ref_checked(
                                &format!("refs/heads/{branch}"),
                                &remote,
                                &local,
                            ) {
                                tracing::warn!(error = %e, branch, "develop: could not fast-forward the branch");
                                notes.push(DevelopNote::BranchDiverged {
                                    branch: branch.to_string(),
                                });
                            }
                        } else if !git_repo.is_ancestor(&remote, &local) {
                            notes.push(DevelopNote::BranchDiverged {
                                branch: branch.to_string(),
                            });
                        }
                    }
                }
                if let Err(e) = git_repo.worktree_add_existing_branch(dest, branch) {
                    if std::fs::symlink_metadata(dest).is_ok() {
                        return Err(Error::DevelopPathExists(dest.to_path_buf()));
                    }
                    // Another worktree has it (a slot of another session, made meanwhile).
                    let in_use = git_repo
                        .worktree_list()
                        .map(|list| list.iter().any(|w| w.branch.as_deref() == Some(branch)))
                        .unwrap_or(false);
                    if in_use {
                        return Err(Error::DevelopBranchExists(branch.to_string()));
                    }
                    return Err(e);
                }
                Ok(false)
            }
            MoveSource::TrackPr => {
                let remote = match git_repo.rev_parse(&remote_ref) {
                    Ok(sha) => sha,
                    // Not fetched and not at hand: say why.
                    Err(e) => return Err(fetch_error.unwrap_or(e)),
                };
                if let Err(e) = git_repo.worktree_add_tracking_branch(dest, branch, &remote_ref) {
                    return Err(self.classify_failed_add(git_repo, dest, branch, Some(&remote), e));
                }
                Ok(true)
            }
        }
    }
}

/// Fetches the pull request's head branch into `refs/remotes/origin/<branch>` (a forced
/// refspec, so a rewritten branch updates it too). `branch` has passed
/// [`Repo::is_valid_branch_name`].
fn fetch_pr_head(git_repo: &Repo, branch: &str) -> Result<()> {
    git_repo.fetch(
        "origin",
        &format!("+refs/heads/{branch}:refs/remotes/origin/{branch}"),
    )
}

#[cfg(test)]
mod move_tests {
    use super::default_develop_name;

    #[test]
    fn the_default_name_comes_from_the_branch() {
        assert_eq!(default_develop_name("noi/fix-login"), "noi-fix-login");
        assert_eq!(default_develop_name("a//b  c"), "a-b-c");
        assert_eq!(default_develop_name("/x/"), "x");
        assert_eq!(default_develop_name("feat_1.2"), "feat_1.2");
        assert_eq!(default_develop_name("***"), "worktree");
    }
}
