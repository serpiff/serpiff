//! A repository without commits in the Develop mode (docs/design.md §79).

use super::*;
use crate::git::EMPTY_TREE_SHA;
use crate::store::{NewRepo, Store};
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

fn service_for(tmp: &TempDir, clone: &Path) -> (SessionService, RepoId) {
    let store = Store::open_in_memory().expect("store");
    let repo_id = store
        .insert_repo(&NewRepo {
            path: clone.to_path_buf(),
            owner: "o".to_string(),
            name: "r".to_string(),
            worktree_root: None,
        })
        .expect("insert repo");
    (SessionService::new(store, a_config(tmp)), repo_id)
}

/// An empty bare repository and its clone (HEAD unborn, no `origin/HEAD`).
fn unborn_clone(tmp: &TempDir) -> (PathBuf, PathBuf) {
    let bare = tmp.path().join("origin.git");
    std::fs::create_dir_all(&bare).unwrap();
    run(&bare, &["init", "-q", "--bare", "-b", "main"]);
    let clone = tmp.path().join("clone");
    run(
        tmp.path(),
        &[
            "clone",
            "-q",
            bare.to_str().unwrap(),
            clone.to_str().unwrap(),
        ],
    );
    run(
        &clone,
        &["config", "core.hooksPath", "does-not-exist-hooks"],
    );
    run(&clone, &["config", "commit.gpgsign", "false"]);
    (bare, clone)
}

fn head_of(dir: &Path) -> Sha {
    Repo::open(dir).unwrap().rev_parse("HEAD").unwrap()
}

fn empty_tree() -> Sha {
    EMPTY_TREE_SHA.parse().unwrap()
}

#[test]
fn an_empty_clone_is_adopted_as_the_empty_tree_and_refreshes_quietly() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);

    let created = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt");
    assert!(created.created);
    let record = created.record;
    assert_eq!(record.head_sha, empty_tree());
    assert_eq!(record.merge_base_sha, empty_tree());
    assert!(record.head_unborn);
    assert!(record.develop);
    let info = svc.session_info(record.id).expect("info");
    assert_eq!(info.worktree_status, WorktreeStatus::Ok);
    assert!(
        serde_json::to_value(&info).unwrap()["head_unborn"]
            .as_bool()
            .unwrap()
    );

    // Nothing to follow yet, and nothing to fail on.
    assert!(matches!(
        svc.refresh(record.id, None).expect("refresh"),
        RefreshOutcome::Unchanged { .. }
    ));
    assert!(svc.list_files(record.id).expect("files").is_empty());
    assert!(
        svc.commit_list(record.id)
            .expect("commits")
            .commits
            .is_empty()
    );
}

#[test]
fn a_fresh_git_init_is_adopted_by_its_path() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let created = svc
        .create_develop(
            repo_id,
            DevelopRequest::Existing {
                path: dir.path().to_path_buf(),
            },
        )
        .expect("adopt");
    assert_eq!(created.record.head_sha, empty_tree());
    assert_eq!(created.record.merge_base_sha, empty_tree());
}

#[test]
fn local_commits_without_a_base_compare_with_the_empty_tree_until_pushed() {
    let tmp = TempDir::new().unwrap();
    let (bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    let id = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt")
        .record
        .id;

    // The first commit: the next refresh moves to it, with the base still missing.
    write_file(&clone, "a.txt", "a\n");
    write_file(&clone, "b.txt", "b\n");
    commit_all(&clone, "first");
    let first = head_of(&clone);
    assert_eq!(
        svc.session_info(id).unwrap().worktree_status,
        WorktreeStatus::Stale
    );
    assert!(matches!(
        svc.refresh(id, None).expect("refresh"),
        RefreshOutcome::Updated { .. }
    ));
    let record = svc.get_session(id).unwrap();
    assert_eq!(record.head_sha, first);
    assert_eq!(record.merge_base_sha, empty_tree());
    assert!(!record.head_unborn);
    assert_eq!(
        svc.session_info(id).unwrap().worktree_status,
        WorktreeStatus::Ok
    );
    let files = svc.list_files(id).expect("files");
    assert_eq!(files.len(), 2);
    assert!(files.iter().all(|f| f.kind == ChangeKind::Added));
    assert_eq!(svc.commit_list(id).unwrap().commits.len(), 1);
    // Still no base: a quiet no-op.
    assert!(matches!(
        svc.refresh(id, None).expect("refresh"),
        RefreshOutcome::Unchanged { .. }
    ));
    assert_eq!(svc.get_session(id).unwrap().merge_base_sha, empty_tree());

    // Pushed: the base exists now, with the same head.
    run(&clone, &["push", "-q", "origin", "main"]);
    let _ = bare;
    assert!(matches!(
        svc.refresh(id, None).expect("refresh"),
        RefreshOutcome::Updated { .. }
    ));
    let record = svc.get_session(id).unwrap();
    assert_eq!(record.head_sha, first);
    assert_eq!(record.merge_base_sha, first);
    assert!(svc.list_files(id).unwrap().is_empty());
}

#[test]
fn a_clone_with_commits_but_no_origin_main_is_adopted_with_the_empty_tree_as_base() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "first");
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let created = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt");
    assert_eq!(created.record.head_sha, head_of(dir.path()));
    assert_eq!(created.record.merge_base_sha, empty_tree());
    assert_eq!(svc.list_files(created.record.id).unwrap().len(), 1);
}

#[test]
fn the_changes_of_an_unborn_branch_show_the_files_as_new() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    let id = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt")
        .record
        .id;
    write_file(&clone, "README.md", "# hi\n");
    write_file(&clone, "src/main.rs", "fn main() {}\n");

    let info = svc
        .worktree_changes(id, ChangesRange::Branch, None)
        .expect("changes");
    assert_eq!(info.commits_ahead, 0);
    assert_eq!(info.files, 2);
    assert_eq!(info.uncommitted_files, 2);
    assert_eq!(info.base_sha, empty_tree());
    assert_eq!(info.head_sha, empty_tree());
    let files = svc
        .snapshot_files(id, info.base_sha.as_ref(), info.tree_sha.as_ref())
        .expect("files");
    assert_eq!(files.len(), 2);
    assert!(files.iter().all(|f| f.kind == ChangeKind::Added));
}

#[test]
fn a_head_switched_to_an_unborn_branch_afterwards_stays_409() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "first");
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let id = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt")
        .record
        .id;
    run(dir.path(), &["checkout", "-q", "--orphan", "fresh"]);
    match svc.worktree_changes(id, ChangesRange::Branch, None) {
        Err(Error::ChangesUnavailable { code, .. }) => assert_eq!(code, "unborn_head"),
        other => panic!("expected 409 unborn_head, got {other:?}"),
    }
}

#[test]
fn a_review_session_of_an_unborn_branch_is_refused() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    match svc.create_session(CreateSession {
        repo_id,
        kind: SessionKind::LocalBranch {
            name: "main".to_string(),
        },
        title: None,
        base_ref: None,
        external_worktree: None,
    }) {
        Err(Error::ChangesUnavailable { code, message }) => {
            assert_eq!(code, "unborn_head");
            assert_eq!(message, "This branch has no commits yet.");
        }
        other => panic!("expected 409 unborn_head, got {other:?}"),
    }
}

#[test]
fn a_new_worktree_from_an_empty_repository_says_so() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    match svc.create_develop(
        repo_id,
        DevelopRequest::New {
            name: "x".to_string(),
            branch: "x".to_string(),
            base_ref: None,
        },
    ) {
        Err(Error::ChangesUnavailable { code, message }) => {
            assert_eq!(code, "unborn_head");
            assert_eq!(message, UNBORN_REPO_MESSAGE);
        }
        other => panic!("expected 409 unborn_head, got {other:?}"),
    }
}

#[test]
fn the_zero_head_of_an_unborn_worktree_is_no_commit() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let repo = Repo::open(&clone).unwrap();
    let list = repo.worktree_list().unwrap();
    assert_eq!(list[0].head, None);
    assert_eq!(list[0].branch.as_deref(), Some("main"));
    assert!(repo.branch_is_unborn("main"));
    assert!(!repo.branch_is_unborn("nope"));
}

#[test]
fn the_unborn_worktree_is_listed_and_classified_as_a_worktree() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    let listed = svc.suggest_worktrees(repo_id).expect("suggest");
    let row = listed
        .iter()
        .find(|w| w.branch.as_deref() == Some("main"))
        .expect("the clone is listed");
    assert_eq!(row.head_sha, empty_tree());
    let target = svc.develop_target(repo_id, "main").expect("target");
    assert_eq!(target.kind, DevelopTargetKind::Worktree);
    // `Branch: main` adopts the clone like `clone: true`.
    let created = svc
        .create_develop(
            repo_id,
            DevelopRequest::New {
                name: "x".to_string(),
                branch: "main".to_string(),
                base_ref: None,
            },
        )
        .expect("adopt by branch");
    assert_eq!(created.record.head_sha, empty_tree());
    assert!(created.record.develop);
}

#[test]
fn after_the_first_commit_the_worktree_is_ahead_and_changes_count_it() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    let id = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt")
        .record
        .id;
    write_file(&clone, "a.txt", "a\n");
    commit_all(&clone, "first");

    // Before the next refresh.
    let info = svc.session_info(id).unwrap();
    assert_eq!(info.worktree_status, WorktreeStatus::Stale);
    let head = info.worktree_head.expect("worktree head");
    assert_eq!(head.relation, WorktreeHeadRelation::Ahead);
    assert_eq!(head.sha, head_of(&clone));
    let changes = svc
        .worktree_changes(id, ChangesRange::Branch, None)
        .expect("changes");
    assert_eq!(changes.commits_ahead, 1);
    assert_eq!(changes.files, 1);
}

#[test]
fn a_base_with_unrelated_history_is_the_empty_tree_for_develop() {
    let tmp = TempDir::new().unwrap();
    let (bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    let id = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt")
        .record
        .id;
    // Someone else pushes main; this clone fetches it but keeps its own history.
    let (other, _) = init_repo();
    write_file(other.path(), "theirs.txt", "t\n");
    commit_all(other.path(), "theirs");
    run(
        other.path(),
        &["push", "-q", bare.to_str().unwrap(), "main"],
    );
    run(&clone, &["fetch", "-q", "origin"]);
    write_file(&clone, "mine.txt", "m\n");
    commit_all(&clone, "mine");

    assert!(matches!(
        svc.refresh(id, None).expect("refresh"),
        RefreshOutcome::Updated { .. }
    ));
    let record = svc.get_session(id).unwrap();
    assert_eq!(record.head_sha, head_of(&clone));
    assert_eq!(record.merge_base_sha, empty_tree());
    assert!(matches!(
        svc.refresh(id, None).expect("refresh again"),
        RefreshOutcome::Unchanged { .. }
    ));
}

#[test]
fn a_misnamed_base_is_still_an_error_when_the_remote_has_branches() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "first");
    // The remote only has `master`, and the default base `origin/main` is not there.
    let head = head_of(dir.path());
    run(
        dir.path(),
        &["update-ref", "refs/remotes/origin/master", head.as_ref()],
    );
    let (svc, repo_id) = service_for(&tmp, dir.path());
    match svc.create_develop(repo_id, DevelopRequest::Clone) {
        Err(Error::RefNotFound(_)) => {}
        other => panic!("expected RefNotFound, got {other:?}"),
    }
}

#[test]
fn a_review_session_still_fails_a_refresh_when_its_base_is_gone() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "base");
    let base = head_of(dir.path());
    run(
        dir.path(),
        &["update-ref", "refs/remotes/origin/main", base.as_ref()],
    );
    let wt = tmp.path().join("wt");
    run(
        dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feature",
            wt.to_str().unwrap(),
        ],
    );
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let session = svc
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("origin/main".to_string()),
            external_worktree: Some(wt.clone()),
        })
        .expect("session");
    assert!(!session.develop);
    run(
        dir.path(),
        &["update-ref", "-d", "refs/remotes/origin/main"],
    );
    write_file(&wt, "b.txt", "b\n");
    commit_all(&wt, "more");
    match svc.refresh(session.id, None) {
        Err(Error::RefNotFound(_)) => {}
        other => panic!("expected RefNotFound, got {other:?}"),
    }
}

#[test]
fn the_empty_tree_is_never_handed_to_git_as_a_commit() {
    let (dir, repo) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "first");
    let head = head_of(dir.path());
    let empty = empty_tree();
    assert!(!repo.has_commits_not_in(&empty, &head).unwrap());
    assert!(repo.has_commits_not_in(&head, &empty).unwrap());
    assert!(repo.log_range(&empty, &[]).unwrap().is_empty());
    assert_eq!(
        repo.log_range(&head, std::slice::from_ref(&empty))
            .unwrap()
            .len(),
        1
    );
    assert_eq!(repo.rev_list_count(&head, &empty).unwrap(), 0);
    assert_eq!(repo.rev_list_count(&empty, &head).unwrap(), 1);
    assert!(!repo.is_ancestor(&empty, &head));
    assert!(!repo.is_ancestor(&head, &empty));
}

#[test]
fn an_ordinary_develop_session_does_not_lose_its_merge_base_when_the_base_ref_is_gone() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "base");
    let base = head_of(dir.path());
    // `origin/other` stays, so the remote is not "empty".
    for name in ["main", "other"] {
        run(
            dir.path(),
            &[
                "update-ref",
                &format!("refs/remotes/origin/{name}"),
                base.as_ref(),
            ],
        );
    }
    let wt = tmp.path().join("wt");
    run(
        dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feature",
            wt.to_str().unwrap(),
        ],
    );
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let session = svc
        .create_develop(repo_id, DevelopRequest::Existing { path: wt.clone() })
        .expect("adopt")
        .record;
    assert!(session.develop);
    assert_eq!(session.merge_base_sha, base);

    run(
        dir.path(),
        &["update-ref", "-d", "refs/remotes/origin/main"],
    );
    write_file(&wt, "b.txt", "b\n");
    commit_all(&wt, "more");
    match svc.refresh(session.id, None) {
        Err(Error::RefNotFound(_)) => {}
        other => panic!("expected RefNotFound, got {other:?}"),
    }
    assert_eq!(svc.get_session(session.id).unwrap().merge_base_sha, base);
}

#[test]
fn a_base_fetched_after_the_first_local_commits_is_the_empty_tree_at_adoption() {
    let tmp = TempDir::new().unwrap();
    let (bare, clone) = unborn_clone(&tmp);
    write_file(&clone, "mine.txt", "m\n");
    commit_all(&clone, "mine");
    // Someone else pushes an unrelated main; this clone fetches it.
    let (other, _) = init_repo();
    write_file(other.path(), "theirs.txt", "t\n");
    commit_all(other.path(), "theirs");
    run(
        other.path(),
        &["push", "-q", bare.to_str().unwrap(), "main"],
    );
    run(&clone, &["fetch", "-q", "origin"]);
    let (svc, repo_id) = service_for(&tmp, &clone);
    let created = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt");
    assert_eq!(created.record.head_sha, head_of(&clone));
    assert_eq!(created.record.merge_base_sha, empty_tree());
}

#[test]
fn a_session_with_the_empty_tree_as_base_refreshes_before_it_is_marked_develop() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    let (svc, repo_id) = service_for(&tmp, &clone);
    // The window between the creation and `set_session_develop`.
    let (record, _) = svc
        .create_session_inner(
            CreateSession {
                repo_id,
                kind: SessionKind::LocalBranch {
                    name: "main".to_string(),
                },
                title: None,
                base_ref: None,
                external_worktree: Some(clone.clone()),
            },
            None,
            None,
            true,
        )
        .expect("create");
    assert!(!record.develop);
    assert_eq!(record.head_sha, empty_tree());
    write_file(&clone, "a.txt", "a\n");
    commit_all(&clone, "first");
    svc.refresh(record.id, None).expect("refresh");
    let after = svc.get_session(record.id).unwrap();
    assert_eq!(after.head_sha, head_of(&clone));
    assert_eq!(after.merge_base_sha, empty_tree());
}

#[test]
fn a_review_session_does_not_turn_unborn_on_refresh() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "base");
    let wt = tmp.path().join("wt");
    run(
        dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feature",
            wt.to_str().unwrap(),
        ],
    );
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let session = svc
        .create_session(CreateSession {
            repo_id,
            kind: SessionKind::LocalBranch {
                name: "feature".to_string(),
            },
            title: None,
            base_ref: Some("main".to_string()),
            external_worktree: Some(wt.clone()),
        })
        .expect("session");
    assert!(!session.develop);
    // The checked-out branch's ref is removed: the branch is unborn now.
    run(dir.path(), &["update-ref", "-d", "refs/heads/feature"]);
    match svc.refresh(session.id, None) {
        Err(Error::RefNotFound(_)) => {}
        other => panic!("expected RefNotFound, got {other:?}"),
    }
    assert!(
        !svc.get_session(session.id)
            .unwrap()
            .head_sha
            .is_empty_tree()
    );
}

#[test]
fn a_master_repository_without_commits_takes_origin_master_as_its_base() {
    let tmp = TempDir::new().unwrap();
    let (_bare, clone) = unborn_clone(&tmp);
    run(&clone, &["symbolic-ref", "HEAD", "refs/heads/master"]);
    let (svc, repo_id) = service_for(&tmp, &clone);
    let id = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt")
        .record
        .id;
    assert_eq!(svc.get_session(id).unwrap().base_ref, "origin/master");

    write_file(&clone, "a.txt", "a\n");
    commit_all(&clone, "first");
    let first = head_of(&clone);
    svc.refresh(id, None).expect("refresh");
    assert_eq!(svc.get_session(id).unwrap().merge_base_sha, empty_tree());

    run(&clone, &["push", "-q", "origin", "master"]);
    svc.refresh(id, None).expect("refresh");
    let record = svc.get_session(id).unwrap();
    assert_eq!(record.head_sha, first);
    assert_eq!(record.merge_base_sha, first);
}

#[test]
fn a_develop_session_with_commits_does_not_turn_unborn_on_refresh() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "first");
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let id = svc
        .create_develop(repo_id, DevelopRequest::Clone)
        .expect("adopt")
        .record
        .id;
    let before = svc.get_session(id).unwrap().head_sha;
    assert!(!before.is_empty_tree());
    let branch = match svc.get_session(id).unwrap().kind {
        SessionKind::LocalBranch { name } => name,
        other => panic!("{other:?}"),
    };
    run(
        dir.path(),
        &["update-ref", "-d", &format!("refs/heads/{branch}")],
    );
    match svc.refresh(id, None) {
        Err(Error::RefNotFound(_)) => {}
        other => panic!("expected RefNotFound, got {other:?}"),
    }
    assert_eq!(svc.get_session(id).unwrap().head_sha, before);
}

#[test]
fn an_existing_worktree_without_a_remote_is_based_on_the_clones_branch_not_itself() {
    let tmp = TempDir::new().unwrap();
    let (dir, _) = init_repo();
    write_file(dir.path(), "a.txt", "a\n");
    commit_all(dir.path(), "first");
    let wt = tmp.path().join("wt");
    run(
        dir.path(),
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feature",
            wt.to_str().unwrap(),
        ],
    );
    let (svc, repo_id) = service_for(&tmp, dir.path());
    let id = svc
        .create_develop(repo_id, DevelopRequest::Existing { path: wt })
        .expect("adopt")
        .record
        .id;
    assert_eq!(svc.get_session(id).unwrap().base_ref, "origin/main");
}
