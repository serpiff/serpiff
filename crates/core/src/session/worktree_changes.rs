//! The Develop worktree's changes (docs/design.md §69): the files of the
//! worktree written into a git tree (a snapshot), and that tree's diff against
//! the left side of a range, read through the same functions the session's
//! diff and the Commits view (§28) use. No Viewed state is read or written.

use std::collections::VecDeque;

use super::*;

/// How many (base, tree) pairs the server remembers per session.
pub const SNAPSHOT_MEMORY: usize = 8;

/// How many files `tree-files` lists at most (docs/design.md §103).
pub const TREE_FILES_LIMIT: usize = 100_000;

/// The left side of a worktree-changes diff (docs/design.md §69 "範囲").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangesRange {
    /// The merge-base of the session's base and the worktree's HEAD.
    Branch,
    /// The head of the branch's pull request.
    Unpushed,
}

/// The pull request an `unpushed` range is measured from (docs/design.md §68
/// "PR の対象の解決").
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrHead {
    pub number: u64,
    pub head_sha: Sha,
}

/// `POST /api/sessions/{id}/worktree-changes` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorktreeChangesInfo {
    pub range: ChangesRange,
    /// The left side of the diff.
    pub base_sha: Sha,
    /// The snapshot of the worktree: the right side of the diff.
    pub tree_sha: Sha,
    /// The commit checked out in the worktree.
    pub head_sha: Sha,
    /// `git rev-list --count <base_sha>..HEAD`.
    pub commits_ahead: usize,
    /// The files that differ between HEAD and the snapshot.
    pub uncommitted_files: usize,
    /// The files that differ between `base_sha` and the snapshot.
    pub files: usize,
    /// The pull request of an `unpushed` range; `None` for `branch`.
    pub pr_number: Option<u64>,
    /// `unpushed` only: the pull request has a commit the worktree's HEAD
    /// does not reach.
    pub pr_has_more: bool,
}

/// What the service keeps per session for snapshots: a lock that makes them
/// one at a time and the recent (base, tree) pairs.
#[derive(Default)]
pub(super) struct SnapshotMemory {
    serial: Mutex<()>,
    /// Held while the pull request's head is fetched, so two requests do not
    /// fetch the same ref at once (`cannot lock ref`).
    fetching: Mutex<()>,
    recent: Mutex<VecDeque<(Sha, Sha)>>,
}

/// Whether `worktree` is the top level of a worktree of `clone` (the same
/// repository, by its common git directory). Runs the plain `git`, without
/// cleaning the environment (see the call of `worktree_head`).
fn worktree_is_of_clone(worktree: &Path, clone: &Repo) -> bool {
    let Ok(opened) = Repo::open(worktree) else {
        return false;
    };
    if !is_worktree_toplevel(worktree, &opened).unwrap_or(false) {
        return false;
    }
    match (opened.git_common_dir(), clone.git_common_dir()) {
        (Ok(a), Ok(b)) => matches!(
            (std::fs::canonicalize(a), std::fs::canonicalize(b)),
            (Ok(a), Ok(b)) if a == b
        ),
        _ => false,
    }
}

/// A remembered snapshot, with what its diff compares.
struct SnapshotScope {
    session: SessionRecord,
    git_repo: Repo,
    base: Sha,
    tree: Sha,
}

fn unavailable(code: &'static str, message: &str) -> Error {
    Error::ChangesUnavailable {
        code,
        message: message.to_string(),
    }
}

impl SessionService {
    fn snapshot_memory(&self, id: SessionId) -> Arc<SnapshotMemory> {
        let mut all = self.snapshots.lock().unwrap_or_else(|e| e.into_inner());
        all.entry(id).or_default().clone()
    }

    /// `POST /api/sessions/{id}/worktree-changes`: writes the worktree into a
    /// tree and remembers (base, tree). `pr` is the pull request of the
    /// session ([`ChangesRange::Unpushed`] needs one, else 409
    /// `no_pull_request`). Snapshots of one session run one at a time.
    pub fn worktree_changes(
        &self,
        id: SessionId,
        range: ChangesRange,
        pr: Option<PrHead>,
    ) -> Result<WorktreeChangesInfo> {
        let session = self.get_session(id)?;
        let memory = self.snapshot_memory(id);

        let worktree = &session.worktree_path;
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        let missing = || unavailable("worktree_missing", "the worktree was not found");
        // The directory must be the top level of a worktree of this clone:
        // a directory that lost its `.git` (or points at a pruned gitdir)
        // would otherwise be read as part of whatever repository encloses it.
        if worktree.as_os_str().is_empty()
            || !worktree.is_dir()
            || !worktree_is_of_clone(worktree, &git_repo)
        {
            return Err(missing());
        }
        let head = match git_repo.worktree_head_or_unborn(worktree) {
            // A session made while the branch had no commits (docs/design.md §79) compares the
            // worktree with the empty tree. A HEAD switched to a branch without commits after
            // the session was made is 409.
            Ok(head) if head.is_empty_tree() && !session.head_sha.is_empty_tree() => {
                return Err(unavailable("unborn_head", UNBORN_HEAD_MESSAGE));
            }
            Ok(head) => head,
            Err(Error::RefNotFound(_)) => {
                return Err(unavailable("unborn_head", UNBORN_HEAD_MESSAGE));
            }
            // `git` here is the plain one (the environment is not cleaned, as
            // the snapshot's calls are): these only decide whether the
            // directory is a worktree, and `GIT_DIR` and the like would
            // make that answer something else.
            Err(Error::NotARepo(_)) => return Err(missing()),
            Err(Error::Git { stderr, .. }) if stderr.contains("not a git repository") => {
                return Err(missing());
            }
            Err(e) => return Err(e),
        };

        // The pull request's head is fetched (a network call) outside the
        // serialization below.
        let (base, pr_number, pr_has_more) = match range {
            ChangesRange::Branch => (
                self.branch_range_base(&session, &git_repo, &head)?,
                None,
                false,
            ),
            ChangesRange::Unpushed => {
                let pr = pr.ok_or_else(|| {
                    unavailable("no_pull_request", "the branch has no pull request")
                })?;
                Self::ensure_pr_head(&memory, &session, &git_repo, &pr.head_sha)?;
                let more = git_repo.has_commits_not_in(&pr.head_sha, &head)?;
                (pr.head_sha, Some(pr.number), more)
            }
        };

        // Only the two git calls that write the tree are serialized.
        let tree = {
            let _serial = memory.serial.lock().unwrap_or_else(|e| e.into_inner());
            git_repo.worktree_snapshot_tree(worktree)?
        };
        let commits_ahead = git_repo.rev_list_count(&base, &head)?;
        let uncommitted_files = git_repo.diff_name_status(&head, &tree)?.len();
        let files = git_repo.diff_name_status(&base, &tree)?.len();

        let mut recent = memory.recent.lock().unwrap_or_else(|e| e.into_inner());
        let pair = (base.clone(), tree.clone());
        recent.retain(|p| *p != pair);
        recent.push_back(pair);
        while recent.len() > SNAPSHOT_MEMORY {
            recent.pop_front();
        }

        Ok(WorktreeChangesInfo {
            range,
            base_sha: base,
            tree_sha: tree,
            head_sha: head,
            commits_ahead,
            uncommitted_files,
            files,
            pr_number,
            pr_has_more,
        })
    }

    /// The merge-base of the session's `base_ref` and the worktree's `head`.
    /// A `base_ref` that no longer resolves, or histories with no common
    /// ancestor, fall back to the session's stored merge-base.
    fn branch_range_base(
        &self,
        session: &SessionRecord,
        git_repo: &Repo,
        head: &Sha,
    ) -> Result<Sha> {
        match git_repo.merge_base_opt(&session.base_ref, head.as_ref()) {
            Ok(Some(base)) => Ok(base),
            // The base branch is not in the clone, or the histories share no
            // ancestor (`git merge-base` exits 1 and says nothing).
            Ok(None) | Err(Error::RefNotFound(_)) => Ok(session.merge_base_sha.clone()),
            Err(e) => Err(e),
        }
    }

    /// The pull request's head must be in the clone: fetched once from
    /// `origin` when it is not, else 409 `pr_head_missing`.
    fn ensure_pr_head(
        memory: &SnapshotMemory,
        session: &SessionRecord,
        git_repo: &Repo,
        pr_head: &Sha,
    ) -> Result<()> {
        let present = |git_repo: &Repo| {
            git_repo
                .existing_commits(std::slice::from_ref(pr_head))
                .map(|found| found.contains(pr_head))
        };
        if present(git_repo)? {
            return Ok(());
        }
        // One fetch at a time; the one that waited looks again first.
        let _fetching = memory.fetching.lock().unwrap_or_else(|e| e.into_inner());
        if present(git_repo)? {
            return Ok(());
        }
        let branch = match &session.kind {
            SessionKind::LocalBranch { name } => Some(name.clone()),
            // `owner:branch` is a fork's branch, which `origin` does not have.
            SessionKind::PullRequest { .. } => session
                .head_label
                .clone()
                .filter(|label| !label.contains(':')),
        };
        if let Some(branch) = branch
            && let Err(e) = git_repo.fetch_origin_branch(&branch)
        {
            tracing::debug!(error = %e, %branch, "worktree changes: fetching the pull request's head failed");
        }
        if present(git_repo)? {
            Ok(())
        } else {
            Err(unavailable(
                "pr_head_missing",
                "the pull request's head is not in this clone",
            ))
        }
    }

    /// The remembered snapshot (`base`, `tree`) of the session, else 404
    /// [`Error::SnapshotUnknown`] (also for a value that is not a full sha).
    fn snapshot_scope(&self, id: SessionId, base: &str, tree: &str) -> Result<SnapshotScope> {
        let session = self.get_session(id)?;
        let unknown = || Error::SnapshotUnknown(format!("{base}..{tree}"));
        let (Ok(base), Ok(tree)) = (base.parse::<Sha>(), tree.parse::<Sha>()) else {
            return Err(unknown());
        };
        let memory = self.snapshot_memory(id);
        let known = memory
            .recent
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&(base.clone(), tree.clone()));
        if !known {
            return Err(unknown());
        }
        let repo = self.get_repo(session.repo_id)?;
        let git_repo = open_registered_clone(&repo.path)?;
        Ok(SnapshotScope {
            session,
            git_repo,
            base,
            tree,
        })
    }

    /// Checks (`base`, `tree`) against the remembered snapshots, for the LSP
    /// routes that join `in_diff` / `status` against the snapshot's diff. The
    /// result is shaped like [`SessionService::check_commit`]'s: `commit` is
    /// the snapshot's tree and `base` its left side.
    pub fn check_snapshot(&self, id: SessionId, base: &str, tree: &str) -> Result<CheckedCommit> {
        let scope = self.snapshot_scope(id, base, tree)?;
        Ok(CheckedCommit {
            commit: scope.tree,
            base: scope.base,
        })
    }

    /// `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/files`.
    pub fn snapshot_files(&self, id: SessionId, base: &str, tree: &str) -> Result<Vec<FileEntry>> {
        let scope = self.snapshot_scope(id, base, tree)?;
        self.stateless_files(
            scope.session.repo_id,
            &scope.git_repo,
            &scope.base,
            &scope.tree,
        )
    }

    /// `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/tree-files`
    /// (docs/design.md §103): every file of the snapshot, up to
    /// [`TREE_FILES_LIMIT`].
    pub fn snapshot_tree_files(
        &self,
        id: SessionId,
        base: &str,
        tree: &str,
    ) -> Result<crate::git::TreeFiles> {
        let scope = self.snapshot_scope(id, base, tree)?;
        scope.git_repo.ls_tree_files(&scope.tree, TREE_FILES_LIMIT)
    }

    /// `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/diff/{*path}`.
    pub fn snapshot_file_diff(
        &self,
        id: SessionId,
        base: &str,
        tree: &str,
        path: &str,
        force: bool,
    ) -> Result<FileDiff> {
        let scope = self.snapshot_scope(id, base, tree)?;
        let (mut diff, _generated) = diff_one_file(
            &self.config,
            &scope.git_repo,
            &scope.base,
            &scope.tree,
            path,
            force,
            false,
        )?;
        diff.head_sha = Some(scope.tree);
        Ok(diff)
    }

    /// `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/rendered/{*path}`.
    pub fn snapshot_rendered_diff(
        &self,
        id: SessionId,
        base: &str,
        tree: &str,
        path: &str,
    ) -> Result<RenderedDiffResponse> {
        if !crate::markdown::is_markdown(path) {
            return Err(Error::NotMarkdown(path.to_string()));
        }
        let scope = self.snapshot_scope(id, base, tree)?;
        rendered_one_file(
            &self.config,
            &scope.git_repo,
            &scope.base,
            &scope.tree,
            path,
        )
    }

    /// `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/blob/{side}/{*path}`,
    /// `side` being `base` or `head` (the snapshot).
    pub fn snapshot_image_blob(
        &self,
        id: SessionId,
        base: &str,
        tree: &str,
        side: &str,
        path: &str,
    ) -> Result<ImageBlobResolution> {
        let scope = self.snapshot_scope(id, base, tree)?;
        let rev = match side {
            "base" => &scope.base,
            "head" => &scope.tree,
            _ => return Err(Error::BlobNotFound(format!("{side}/{path}"))),
        };
        self.image_blob_at(&scope.session, rev, path)
    }

    /// `GET /api/sessions/{id}/worktree-changes/{base}/{tree}/diffs`.
    pub fn snapshot_all_diffs(
        &self,
        id: SessionId,
        base: &str,
        tree: &str,
    ) -> Result<Vec<SessionFileDiff>> {
        let scope = self.snapshot_scope(id, base, tree)?;
        self.all_diffs_between(None, &scope.git_repo, &scope.base, &scope.tree)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::ChangeKind;
    use crate::store::{NewSession, Store};
    use crate::test_util::{commit_all, init_repo, run, write_file};
    use tempfile::TempDir;

    fn a_config(tmp: &TempDir) -> Config {
        Config {
            port: 3939,
            poll_interval_secs: 60,
            worktree_root: tmp.path().join("worktrees"),
            github_token: crate::config::TokenSource::Gh,
            max_diff_lines: 20_000,
            max_diff_bytes: 5 * 1024 * 1024,
            max_image_bytes: 10 * 1024 * 1024,
            lfs_cache_dir: tmp.path().join("lfs-cache"),
            cargo_target_root: tmp.path().join("cargo-target"),
            kotlin_lsp_root: tmp.path().join("kotlin-lsp"),
            swiftpm_scratch_root: tmp.path().join("swiftpm-scratch"),
            jdtls_data_root: tmp.path().join("jdtls"),
            roslyn_artifacts_root: tmp.path().join("csharp"),
            clangd_data_root: tmp.path().join("cpp"),
            xcode_data_root: tmp.path().join("xcode"),
            lsp_orphans_root: tmp.path().join("lsp-orphans"),
            setup_logs_root: tmp.path().join("setup-logs"),
            storybook_root: tmp.path().join("storybook"),
            bot_avatars_root: tmp.path().join("bot-avatars"),
            lsp: crate::config::LspConfigToml::default(),
            github_viewed_sync: true,
            max_commit_worktrees: 1,
            max_managed_worktrees: 3,
            develop_worktree_root: tmp.path().join("develop"),
            suggestions: Default::default(),
        }
    }

    struct Fixture {
        svc: SessionService,
        id: SessionId,
        /// The clone.
        repo: TempDir,
        /// The Develop worktree on `feature`.
        wt: PathBuf,
        main: Sha,
        _tmp: TempDir,
    }

    fn git_out(dir: &Path, args: &[&str]) -> String {
        let out = crate::git::run_git(dir, args).expect("git");
        String::from_utf8_lossy(&out).trim().to_string()
    }

    /// main: a.txt, b.txt, c.txt, d.txt (+ .gitignore for `ignored.log`).
    /// A worktree on `feature` (made from main) with a local-branch session.
    fn fixture() -> Fixture {
        let tmp = TempDir::new().expect("tempdir");
        let repo = init_repo().0;
        let d = repo.path();
        write_file(d, ".gitignore", "ignored.log\n");
        write_file(d, "a.txt", "a\n");
        write_file(d, "b.txt", "b\n");
        write_file(d, "c.txt", "c\n");
        write_file(d, "d.txt", "line one\nline two\nline three\nline four\n");
        commit_all(d, "base");
        run(d, &["remote", "add", "origin", "git@github.com:o/r.git"]);
        let main: Sha = git_out(d, &["rev-parse", "HEAD"]).parse().expect("sha");
        let wt = tmp.path().join("wt");
        run(
            d,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "feature",
                wt.to_str().unwrap(),
                "main",
            ],
        );
        let svc = SessionService::new(Store::open_in_memory().expect("store"), a_config(&tmp));
        let record = svc.register_repo(d, None).expect("register");
        let id = svc
            .store()
            .insert_session(&NewSession {
                repo_id: record.id,
                kind: SessionKind::LocalBranch {
                    name: "feature".to_string(),
                },
                title: None,
                base_ref: "main".to_string(),
                merge_base_sha: main.clone(),
                head_sha: main.clone(),
                worktree_path: wt.clone(),
                worktree_mode: WorktreeMode::Develop,
            })
            .expect("insert session");
        Fixture {
            svc,
            id,
            repo,
            wt,
            main,
            _tmp: tmp,
        }
    }

    fn paths(files: &[FileEntry]) -> Vec<(&str, ChangeKind)> {
        let mut p: Vec<_> = files
            .iter()
            .map(|f| (f.path.as_str(), f.kind.clone()))
            .collect();
        p.sort_by(|a, b| a.0.cmp(b.0));
        p
    }

    fn index_bytes(wt: &Path) -> Vec<u8> {
        let path = git_out(
            wt,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        );
        std::fs::read(path).expect("read index")
    }

    #[test]
    fn the_snapshot_holds_new_deleted_staged_removed_and_renamed_files_and_leaves_the_index() {
        let f = fixture();
        let wt = f.wt.as_path();
        // Untracked new file, an ignored one, a deletion, a staged edit, a
        // `rm --cached` (the file stays on disk) and a rename with an edit.
        write_file(wt, "new.txt", "new\n");
        write_file(wt, "ignored.log", "noise\n");
        std::fs::remove_file(wt.join("a.txt")).unwrap();
        write_file(wt, "b.txt", "b\nstaged\n");
        run(wt, &["add", "b.txt"]);
        run(wt, &["rm", "-q", "--cached", "c.txt"]);
        run(wt, &["mv", "d.txt", "e.txt"]);
        write_file(
            wt,
            "e.txt",
            "line one\nline two\nline three\nline four\nline five\n",
        );

        let index_before = index_bytes(wt);
        let status_before = git_out(wt, &["status", "--porcelain"]);
        let refs_before = git_out(&f.wt, &["for-each-ref"]);

        let info = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("changes");
        assert_eq!(info.base_sha, f.main);
        assert_eq!(info.head_sha, f.main);
        assert_eq!(info.commits_ahead, 0);
        assert_eq!(info.pr_number, None);
        assert!(!info.pr_has_more);
        assert_eq!(info.files, 4);
        assert_eq!(info.uncommitted_files, 4);

        let files = f
            .svc
            .snapshot_files(f.id, info.base_sha.as_ref(), info.tree_sha.as_ref())
            .expect("files");
        let got = paths(&files);
        assert_eq!(got.len(), 4, "{got:?}");
        assert_eq!(got[0], ("a.txt", ChangeKind::Deleted));
        assert_eq!(got[1], ("b.txt", ChangeKind::Modified));
        // `rm --cached` leaves the file on disk, so it is in the snapshot
        // and not a change; the ignored file is out.
        assert!(
            !got.iter()
                .any(|(p, _)| *p == "c.txt" || *p == "ignored.log")
        );
        assert!(matches!(&got[2], ("e.txt", ChangeKind::Renamed { from, .. }) if from == "d.txt"));
        assert_eq!(got[3], ("new.txt", ChangeKind::Added));
        // No review state is laid over.
        assert!(files.iter().all(|e| !e.viewed && !e.auto_viewed));

        let diff = f
            .svc
            .snapshot_file_diff(
                f.id,
                info.base_sha.as_ref(),
                info.tree_sha.as_ref(),
                "b.txt",
                false,
            )
            .expect("diff");
        assert_eq!(diff.added, 1);
        assert_eq!(diff.head_sha.as_ref(), Some(&info.tree_sha));
        let all = f
            .svc
            .snapshot_all_diffs(f.id, info.base_sha.as_ref(), info.tree_sha.as_ref())
            .expect("diffs");
        assert_eq!(all.len(), 4);
        // The sides of a blob: the old file on the base side, the new on head.
        let checked = f
            .svc
            .check_snapshot(f.id, info.base_sha.as_ref(), info.tree_sha.as_ref())
            .expect("check");
        assert_eq!(checked.commit, info.tree_sha);
        let changed = f
            .svc
            .commit_changed_paths(f.id, &checked.commit, &checked.base)
            .expect("paths");
        assert!(changed.contains("new.txt") && changed.contains("a.txt"));

        // The same content gives the same tree; the real index, status and
        // refs are as they were.
        let again = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("again");
        assert_eq!(again.tree_sha, info.tree_sha);
        assert_eq!(index_bytes(wt), index_before);
        assert_eq!(git_out(wt, &["status", "--porcelain"]), status_before);
        assert_eq!(git_out(&f.wt, &["for-each-ref"]), refs_before);
    }

    #[test]
    fn a_worktree_without_an_index_starts_from_an_empty_one() {
        let f = fixture();
        let index = git_out(
            &f.wt,
            &["rev-parse", "--path-format=absolute", "--git-path", "index"],
        );
        std::fs::remove_file(&index).expect("remove index");
        let info = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("changes");
        // Everything on disk is in the snapshot, so nothing differs from main.
        assert_eq!(info.files, 0);
        assert!(!Path::new(&index).exists(), "the real index is not made");
    }

    #[test]
    fn head_is_the_worktrees_own_not_the_branch_tip_of_the_session() {
        let f = fixture();
        let wt = f.wt.as_path();
        // The worktree moves to another branch and commits there.
        run(wt, &["checkout", "-q", "-b", "other"]);
        write_file(wt, "x.txt", "x\n");
        commit_all(wt, "on other");
        write_file(wt, "y.txt", "y\n");
        let other: Sha = git_out(wt, &["rev-parse", "HEAD"]).parse().unwrap();
        let info = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("changes");
        assert_eq!(info.head_sha, other);
        assert_eq!(info.base_sha, f.main);
        assert_eq!(info.commits_ahead, 1);
        assert_eq!(info.uncommitted_files, 1);
        assert_eq!(info.files, 2);
    }

    #[test]
    fn unpushed_is_measured_from_the_pull_requests_head() {
        let f = fixture();
        let wt = f.wt.as_path();
        write_file(wt, "x.txt", "x\n");
        commit_all(wt, "pushed");
        let pushed: Sha = git_out(wt, &["rev-parse", "HEAD"]).parse().unwrap();
        write_file(wt, "y.txt", "y\n");
        commit_all(wt, "not pushed");
        write_file(wt, "z.txt", "z\n");

        let pr = PrHead {
            number: 7,
            head_sha: pushed.clone(),
        };
        let info = f
            .svc
            .worktree_changes(f.id, ChangesRange::Unpushed, Some(pr))
            .expect("changes");
        assert_eq!(info.base_sha, pushed);
        assert_eq!(info.pr_number, Some(7));
        assert_eq!(info.commits_ahead, 1);
        assert_eq!(info.uncommitted_files, 1);
        assert_eq!(info.files, 2);
        assert!(!info.pr_has_more);

        // A PR head the worktree's HEAD does not reach.
        run(
            f.repo.path(),
            &["checkout", "-q", "-b", "elsewhere", "main"],
        );
        write_file(f.repo.path(), "only-on-pr.txt", "p\n");
        commit_all(f.repo.path(), "only on the PR");
        let elsewhere: Sha = git_out(f.repo.path(), &["rev-parse", "HEAD"])
            .parse()
            .unwrap();
        let info = f
            .svc
            .worktree_changes(
                f.id,
                ChangesRange::Unpushed,
                Some(PrHead {
                    number: 8,
                    head_sha: elsewhere,
                }),
            )
            .expect("changes");
        assert!(info.pr_has_more);
    }

    fn code_of(e: Error) -> &'static str {
        match e {
            Error::ChangesUnavailable { code, .. } => code,
            other => panic!("unexpected error {other:?}"),
        }
    }

    #[test]
    fn the_refusals_carry_their_codes() {
        let f = fixture();
        let wt = f.wt.clone();
        // No pull request.
        let err = f
            .svc
            .worktree_changes(f.id, ChangesRange::Unpushed, None)
            .unwrap_err();
        assert_eq!(code_of(err), "no_pull_request");

        // A PR head that is not in the clone, and `origin` cannot give it.
        run(
            f.repo.path(),
            &["remote", "set-url", "origin", "/nonexistent/serpiff-origin"],
        );
        let missing: Sha = "a".repeat(40).parse().unwrap();
        let err = f
            .svc
            .worktree_changes(
                f.id,
                ChangesRange::Unpushed,
                Some(PrHead {
                    number: 1,
                    head_sha: missing,
                }),
            )
            .unwrap_err();
        assert_eq!(code_of(err), "pr_head_missing");

        // A branch with no commits.
        run(&wt, &["checkout", "-q", "--orphan", "fresh"]);
        let err = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .unwrap_err();
        assert_eq!(code_of(err), "unborn_head");

        // The worktree is gone.
        std::fs::remove_dir_all(&wt).unwrap();
        let err = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .unwrap_err();
        assert_eq!(code_of(err), "worktree_missing");

        // No such session.
        let err = f
            .svc
            .worktree_changes(SessionId(9999), ChangesRange::Branch, None)
            .unwrap_err();
        assert!(matches!(err, Error::NotFound("session", 9999)));
    }

    #[test]
    fn only_the_last_eight_snapshots_are_remembered() {
        let f = fixture();
        let mut made = Vec::new();
        for i in 0..SNAPSHOT_MEMORY + 1 {
            write_file(&f.wt, "n.txt", &format!("{i}\n"));
            let info = f
                .svc
                .worktree_changes(f.id, ChangesRange::Branch, None)
                .expect("changes");
            made.push((info.base_sha, info.tree_sha));
        }
        let ask = |pair: &(Sha, Sha)| f.svc.snapshot_files(f.id, pair.0.as_ref(), pair.1.as_ref());
        assert!(matches!(ask(&made[0]), Err(Error::SnapshotUnknown(_))));
        for pair in &made[1..] {
            assert!(ask(pair).is_ok());
        }
        // Making the oldest remembered one again keeps it and drops the next.
        write_file(&f.wt, "n.txt", "1\n");
        f.svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("again");
        write_file(&f.wt, "n.txt", "zzz\n");
        f.svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("newer");
        assert!(ask(&made[1]).is_ok());
        assert!(matches!(ask(&made[2]), Err(Error::SnapshotUnknown(_))));
        // Neither an unknown pair nor a non-sha is served, and the base side
        // matters.
        let other_base = (f.main.clone(), "b".repeat(40).parse::<Sha>().unwrap());
        assert!(matches!(ask(&other_base), Err(Error::SnapshotUnknown(_))));
        assert!(matches!(
            f.svc.snapshot_files(f.id, "main", "HEAD"),
            Err(Error::SnapshotUnknown(_))
        ));
        assert!(matches!(
            f.svc.check_snapshot(f.id, "x", "y"),
            Err(Error::SnapshotUnknown(_))
        ));
    }

    /// A second session on the fixture's repository, for a worktree at
    /// `path` on `branch`, against `base_ref`.
    fn another_session(f: &Fixture, path: &Path, branch: &str, base_ref: &str) -> SessionId {
        let repo_id = f.svc.get_session(f.id).expect("session").repo_id;
        f.svc
            .store()
            .insert_session(&NewSession {
                repo_id,
                kind: SessionKind::LocalBranch {
                    name: branch.to_string(),
                },
                title: None,
                base_ref: base_ref.to_string(),
                merge_base_sha: f.main.clone(),
                head_sha: f.main.clone(),
                worktree_path: path.to_path_buf(),
                worktree_mode: WorktreeMode::Develop,
            })
            .expect("insert session")
    }

    #[test]
    fn a_directory_that_lost_its_git_is_not_read_as_the_enclosing_repository() {
        let f = fixture();
        // An unrelated repository that encloses the worktree's directory.
        let outer = init_repo().0;
        write_file(outer.path(), "outer.txt", "o\n");
        commit_all(outer.path(), "outer");
        let inner = outer.path().join("wt2");
        run(
            f.repo.path(),
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "f2",
                inner.to_str().unwrap(),
                "main",
            ],
        );
        std::fs::remove_file(inner.join(".git")).expect("remove .git");
        write_file(&inner, "stray.txt", "s\n");
        let index_before = index_bytes(outer.path());
        let id = another_session(&f, &inner, "f2", "main");
        let err = f
            .svc
            .worktree_changes(id, ChangesRange::Branch, None)
            .unwrap_err();
        assert_eq!(code_of(err), "worktree_missing");
        assert_eq!(index_bytes(outer.path()), index_before);
        assert!(git_out(outer.path(), &["status", "--porcelain"]).contains("wt2/"));

        // A directory pointing at a pruned gitdir is the same.
        let pruned = outer.path().join("wt3");
        run(
            f.repo.path(),
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "f3",
                pruned.to_str().unwrap(),
                "main",
            ],
        );
        let admin = git_out(
            &pruned,
            &["rev-parse", "--path-format=absolute", "--git-dir"],
        );
        std::fs::remove_dir_all(admin).expect("prune");
        let id = another_session(&f, &pruned, "f3", "main");
        let err = f
            .svc
            .worktree_changes(id, ChangesRange::Branch, None)
            .unwrap_err();
        assert_eq!(code_of(err), "worktree_missing");
        assert_eq!(index_bytes(outer.path()), index_before);
    }

    #[test]
    fn an_untracked_nested_repository_does_not_fail_the_snapshot() {
        let f = fixture();
        let nested = f.wt.join("inner");
        std::fs::create_dir_all(&nested).unwrap();
        run(&nested, &["init", "-q"]);
        write_file(&nested, "in.txt", "in\n");
        write_file(&f.wt, "new.txt", "new\n");
        let info = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("changes");
        // The files that could be added are in the snapshot.
        let files = f
            .svc
            .snapshot_files(f.id, info.base_sha.as_ref(), info.tree_sha.as_ref())
            .expect("files");
        assert!(files.iter().any(|e| e.path == "new.txt"));
    }

    #[test]
    fn the_clone_itself_can_be_the_worktree() {
        let f = fixture();
        // The index path `--git-path` prints is relative here.
        write_file(f.repo.path(), "in-clone.txt", "x\n");
        let id = another_session(&f, f.repo.path(), "main", "main");
        let index_before = index_bytes(f.repo.path());
        let info = f
            .svc
            .worktree_changes(id, ChangesRange::Branch, None)
            .expect("changes");
        assert_eq!(info.files, 1);
        assert_eq!(index_bytes(f.repo.path()), index_before);
    }

    #[test]
    fn a_base_that_cannot_be_resolved_falls_back_to_the_stored_merge_base() {
        let f = fixture();
        write_file(&f.wt, "w.txt", "w\n");
        // The base branch is not in the clone.
        let id = another_session(&f, &f.wt, "feature", "origin/gone");
        let info = f
            .svc
            .worktree_changes(id, ChangesRange::Branch, None)
            .expect("changes");
        assert_eq!(info.base_sha, f.main);
        assert_eq!(info.files, 1);

        // HEAD shares no ancestor with the base.
        run(&f.wt, &["checkout", "-q", "--orphan", "lone"]);
        run(&f.wt, &["rm", "-rfq", "."]);
        write_file(&f.wt, "lone.txt", "l\n");
        commit_all(&f.wt, "unrelated");
        let info = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("changes");
        assert_eq!(info.base_sha, f.main);
    }

    #[test]
    fn a_pull_request_head_the_clone_lacks_is_fetched_from_origin() {
        let f = fixture();
        let tmp = TempDir::new().expect("tempdir");
        let bare = tmp.path().join("origin.git");
        run(
            tmp.path(),
            &["init", "-q", "--bare", "-b", "main", bare.to_str().unwrap()],
        );
        run(
            f.repo.path(),
            &["remote", "set-url", "origin", bare.to_str().unwrap()],
        );
        run(f.repo.path(), &["push", "-q", "origin", "main"]);
        // Somebody else pushes `feature`.
        let other = tmp.path().join("other");
        run(
            tmp.path(),
            &[
                "clone",
                "-q",
                bare.to_str().unwrap(),
                other.to_str().unwrap(),
            ],
        );
        run(&other, &["checkout", "-q", "-b", "feature"]);
        write_file(&other, "theirs.txt", "t\n");
        commit_all(&other, "theirs");
        run(&other, &["push", "-q", "origin", "feature"]);
        let theirs: Sha = git_out(&other, &["rev-parse", "HEAD"]).parse().unwrap();
        let clone = Repo::open(f.repo.path()).unwrap();
        assert!(
            clone
                .existing_commits(std::slice::from_ref(&theirs))
                .unwrap()
                .is_empty()
        );

        let info = f
            .svc
            .worktree_changes(
                f.id,
                ChangesRange::Unpushed,
                Some(PrHead {
                    number: 3,
                    head_sha: theirs.clone(),
                }),
            )
            .expect("changes");
        assert_eq!(info.base_sha, theirs);
        assert!(info.pr_has_more);
    }

    #[test]
    fn deleting_the_session_forgets_its_snapshots() {
        let f = fixture();
        f.svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .expect("changes");
        assert!(f.svc.snapshots.lock().unwrap().contains_key(&f.id));
        f.svc.delete_session(f.id).expect("delete");
        assert!(!f.svc.snapshots.lock().unwrap().contains_key(&f.id));
    }

    #[test]
    fn a_snapshot_git_could_not_finish_is_an_error_and_leaves_no_scratch() {
        let f = fixture();
        // `safecrlf` makes `git add` stop with a `fatal:` (exit 128) on a
        // new file that has CRLF the autocrlf setting would change.
        run(f.repo.path(), &["config", "core.autocrlf", "input"]);
        run(f.repo.path(), &["config", "core.safecrlf", "true"]);
        write_file(&f.wt, "crlf.txt", "a\r\nb\r\n");
        write_file(&f.wt, "b.txt", "b\nchanged\n");
        let err = f
            .svc
            .worktree_changes(f.id, ChangesRange::Branch, None)
            .unwrap_err();
        assert!(matches!(err, Error::Git { .. }), "{err:?}");

        // The scratch directory of the failed run is gone, and of a
        // successful one too.
        let root = TempDir::new().expect("tempdir");
        let repo = Repo::open(f.repo.path()).expect("open");
        assert!(repo.worktree_snapshot_tree_in(&f.wt, root.path()).is_err());
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
        std::fs::remove_file(f.wt.join("crlf.txt")).unwrap();
        repo.worktree_snapshot_tree_in(&f.wt, root.path())
            .expect("snapshot");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }
}
