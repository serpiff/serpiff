//! Resolving a `<repo>` (by name, or inferred from the current directory)
//! against the repositories the running serpiff has registered
//! (docs/design.md §30 "`<repo>`"). The resolvers live in
//! `serpiff_core::resolve`, shared with the server.

use std::path::{Path, PathBuf};

use serde::Deserialize;

pub use serpiff_core::resolve::{
    RegisteredRepo, canon, git_paths, infer_repo, match_by_paths, pick_repo,
};

/// The fields of a `GET /api/repos` row the CLI looks at (the rest is
/// ignored; `--json` prints the raw response instead).
#[derive(Debug, Clone, Deserialize)]
pub struct RepoRow {
    pub id: i64,
    pub path: PathBuf,
    pub owner: String,
    pub name: String,
}

impl RepoRow {
    pub fn full_name(&self) -> String {
        format!("{}/{}", self.owner, self.name)
    }
}

impl RegisteredRepo for RepoRow {
    fn repo_path(&self) -> &Path {
        &self.path
    }
    fn repo_owner(&self) -> &str {
        &self.owner
    }
    fn repo_name(&self) -> &str {
        &self.name
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::target::RepoRef;
    use std::process::Command;

    fn row(id: i64, path: &str, owner: &str, name: &str) -> RepoRow {
        RepoRow {
            id,
            path: PathBuf::from(path),
            owner: owner.to_string(),
            name: name.to_string(),
        }
    }

    fn spec(s: &str) -> RepoRef {
        s.parse().unwrap()
    }

    #[test]
    fn picks_by_full_name_and_by_unique_name() {
        let repos = [row(1, "/a", "noi", "serpiff"), row(2, "/b", "noi", "other")];
        assert_eq!(pick_repo(&repos, &spec("noi/serpiff")).unwrap().id, 1);
        assert_eq!(pick_repo(&repos, &spec("other")).unwrap().id, 2);
        assert_eq!(pick_repo(&repos, &spec("NOI/Serpiff")).unwrap().id, 1);
    }

    #[test]
    fn ambiguous_name_lists_candidates() {
        let repos = [row(1, "/a", "noi", "x"), row(2, "/b", "other", "x")];
        let err = pick_repo(&repos, &spec("x")).unwrap_err().to_string();
        assert!(err.contains("noi/x") && err.contains("other/x"), "{err}");
        assert_eq!(pick_repo(&repos, &spec("other/x")).unwrap().id, 2);
    }

    #[test]
    fn the_resolve_errors_follow_the_language() {
        let repos = [row(1, "/a", "noi", "x")];
        let err = pick_repo(&repos, &spec("nope")).unwrap_err();
        assert_eq!(
            err.message(serpiff_i18n::Lang::Ja),
            "リポジトリ`nope`は登録されていません。そのクローンの中で`serp repo add <path>`を実行してください"
        );
        let err = infer_repo::<RepoRow>(&[], Path::new("/")).unwrap_err();
        assert!(
            err.message(serpiff_i18n::Lang::Ja)
                .contains("はgitのリポジトリの中にありません"),
            "{err}"
        );
    }

    #[test]
    fn unknown_repo_points_at_repo_add() {
        let repos = [row(1, "/a", "noi", "x")];
        let err = pick_repo(&repos, &spec("nope")).unwrap_err().to_string();
        assert!(err.contains("serp repo add"), "{err}");
        assert!(pick_repo(&repos, &spec("other/x")).is_err());
    }

    fn git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    #[test]
    fn linked_worktree_resolves_to_the_original_clone() {
        let tmp = tempfile::tempdir().unwrap();
        let clone = tmp.path().join("clone");
        std::fs::create_dir(&clone).unwrap();
        git(&clone, &["init", "-q", "-b", "main"]);
        git(&clone, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let linked = tmp.path().join("linked");
        git(
            &clone,
            &["worktree", "add", "-q", linked.to_str().unwrap(), "-b", "w"],
        );
        let other = tmp.path().join("other");
        std::fs::create_dir(&other).unwrap();
        git(&other, &["init", "-q", "-b", "main"]);
        std::fs::create_dir(linked.join("sub")).unwrap();

        let repos = [
            row(1, other.to_str().unwrap(), "o", "other"),
            row(2, clone.to_str().unwrap(), "o", "clone"),
        ];
        assert_eq!(infer_repo(&repos, &clone).unwrap().id, 2);
        assert_eq!(infer_repo(&repos, &linked).unwrap().id, 2);
        assert_eq!(infer_repo(&repos, &linked.join("sub")).unwrap().id, 2);
        assert_eq!(infer_repo(&repos, &other).unwrap().id, 1);
    }

    #[test]
    fn a_registered_linked_worktree_wins_over_its_clone() {
        let tmp = tempfile::tempdir().unwrap();
        let clone = tmp.path().join("clone");
        std::fs::create_dir(&clone).unwrap();
        git(&clone, &["init", "-q", "-b", "main"]);
        git(&clone, &["commit", "-q", "--allow-empty", "-m", "init"]);
        let linked = tmp.path().join("linked");
        git(
            &clone,
            &["worktree", "add", "-q", linked.to_str().unwrap(), "-b", "w"],
        );
        let repos = [
            row(1, clone.to_str().unwrap(), "o", "clone"),
            row(2, linked.to_str().unwrap(), "o", "linked"),
        ];
        assert_eq!(infer_repo(&repos, &linked).unwrap().id, 2);
        assert_eq!(infer_repo(&repos, &clone).unwrap().id, 1);
    }

    #[test]
    fn unregistered_clone_and_non_repo_are_errors() {
        let tmp = tempfile::tempdir().unwrap();
        let clone = tmp.path().join("clone");
        std::fs::create_dir(&clone).unwrap();
        git(&clone, &["init", "-q", "-b", "main"]);
        let err = infer_repo::<RepoRow>(&[], &clone).unwrap_err().to_string();
        assert!(err.contains("serp repo add"), "{err}");

        // A directory outside any repository (the temp dir itself is not in
        // one unless TMPDIR is under a work tree, which would be a broken
        // test environment).
        let plain = tmp.path().join("plain");
        std::fs::create_dir(&plain).unwrap();
        let err = infer_repo::<RepoRow>(&[], &plain).unwrap_err().to_string();
        assert!(err.contains("not inside a git repository"), "{err}");
    }
}
