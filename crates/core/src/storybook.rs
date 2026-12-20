//! Detecting, building and caching Storybook static builds for a changed
//! story file (docs/design.md §21 "Storybook", Issue #161, implementation
//! stage 1 — server side).
//!
//! Split into three layers, in the order they're used:
//!
//! - Pure functions with no I/O ([`is_story_file`], [`find_storybook_project`],
//!   [`find_install`], [`parse_index_json`], [`pair_stories`]): given a
//!   commit's file list (from [`crate::git::Repo::ls_tree`]) or an
//!   already-read `index.json`, decide which project/lockfile/story pairing
//!   applies. Unit tested directly, no git repo needed.
//! - [`find_storybook_bin`]: a real (but cheap, no subprocess) filesystem
//!   check for `node_modules/.bin/storybook` — not pure, but still doesn't
//!   need a git repo to test (a plain directory tree is enough).
//! - [`run_build`]: the actual orchestration — a temporary detached
//!   worktree, `install`, `build`, keep only the output. This one DOES spawn
//!   real subprocesses (`install`'s own program, `storybook build`), so
//!   [`run_build_with`] exists to let this crate's own tests substitute a
//!   fake `install` step that never spawns anything real (docs/design.md §1
//!   "共通ルール（Rust）": no real npm/network call in tests) — same
//!   dependency-injection shape `serpiff-server`'s
//!   `routes::lsp_install::run_install_with` already uses for its own
//!   install command.
//!
//! [`cleanup_repo_cache`]/[`wipe_tmp_root`] are the "片付け" half: called by
//! `serpiff-server` at startup and on session deletion.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc as std_mpsc;
use std::time::{Duration, Instant};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::git::{Repo, Sha};
use crate::model::RepoId;

/// File extensions CSF story files (and `.storybook/main.<ext>`) can use —
/// docs/design.md §21 "対象の story ファイル"/「プロジェクト」. `.mdx` is
/// deliberately excluded (out of scope for #161, per the design doc).
const CSF_EXTENSIONS: &[&str] = &["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"];

/// Whether `path` (a diff's head- or base-side path) is a Storybook CSF
/// story file: its filename contains `.stories.` and its extension is one
/// of [`CSF_EXTENSIONS`] — docs/design.md §21 "対象の story ファイル". `.mdx`
/// story files are out of scope.
pub fn is_story_file(path: &str) -> bool {
    let filename = path.rsplit('/').next().unwrap_or(path);
    let Some((stem, ext)) = filename.rsplit_once('.') else {
        return false;
    };
    stem.contains(".stories") && CSF_EXTENSIONS.contains(&ext)
}

/// The directory component of `path` (everything before the last `/`), or
/// `""` if `path` has no `/` at all (a root-level file). `pub(crate)`
/// (review fix a1/a3) — `SessionService`'s pairing lookup needs this to
/// batch changed files' directories before ever calling git, not just this
/// module's own internal use.
pub(crate) fn parent_dir(path: &str) -> &str {
    path.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("")
}

/// Component file extensions that can be paired with a story file by
/// filename alone — docs/design.md §21 "コンポーネントとペアの story"
/// (implementation stage 3): "コンポーネントの拡張子は tsx / ts / jsx / js /
/// vue / svelte".
const COMPONENT_EXTENSIONS: &[&str] = &["tsx", "ts", "jsx", "js", "vue", "svelte"];

/// Story file extension priority when more than one candidate exists in the
/// same directory — docs/design.md §21 "コンポーネントとペアの story":
/// "story の候補が複数あれば tsx → ts → jsx → js → mts → cts → mjs → cjs の順で
/// 先のもの". Deliberately NOT the same order as [`CSF_EXTENSIONS`] (that
/// list has no priority — it's just "対象の story ファイル" 's unordered
/// allow-list).
const PAIRED_STORY_EXTENSION_PRIORITY: &[&str] =
    &["tsx", "ts", "jsx", "js", "mts", "cts", "mjs", "cjs"];

/// `path`'s directory and stem (filename minus its final extension), IF it
/// is eligible to be paired with a story file at all — docs/design.md §21
/// "コンポーネントとペアの story": the extension must be one of
/// [`COMPONENT_EXTENSIONS`], the stem must not itself contain a `.`
/// (excludes double-extension files like `X.test.tsx` — and, as a
/// convenient side effect, a story file's OWN path: `Button.stories.tsx`'s
/// stem is `Button.stories`, which contains a `.` too, so a story file is
/// never treated as a pairing CANDIDATE in its own right), and the stem
/// must not be `index` (excludes the `Button/index.tsx` per-directory
/// naming convention, where the exported component's name comes from the
/// directory, not this file's own basename — a plain basename match would
/// never find the right story there anyway). `None` for anything
/// ineligible.
///
/// `pub(crate)` (review fix a1) — `SessionService`'s batched pairing lookup
/// needs the (dir, stem) pair directly (to collect distinct directories
/// across many changed files BEFORE ever calling git), not just the
/// membership answer [`find_paired_story_file`] gives.
pub(crate) fn paired_story_candidate_parts(path: &str) -> Option<(&str, &str)> {
    let filename = path.rsplit('/').next().unwrap_or(path);
    let (stem, ext) = filename.rsplit_once('.')?;
    if stem.contains('.') || stem == "index" || !COMPONENT_EXTENSIONS.contains(&ext) {
        return None;
    }
    Some((parent_dir(path), stem))
}

/// Whether `path` is even ELIGIBLE to be paired with a story file (docs/
/// design.md §21 "コンポーネントとペアの story") — a cheap, tree-free check
/// `serpiff_core::session::SessionService` uses to decide whether it's
/// worth fetching a directory listing at all for a particular changed file,
/// before calling [`find_paired_story_file`]/[`first_present_paired_story`]
/// (which need one).
pub fn is_paired_story_candidate(path: &str) -> bool {
    paired_story_candidate_parts(path).is_some()
}

/// The core "try each candidate story extension in priority order against
/// an already-fetched presence set" step — shared by [`find_paired_story_file`]
/// below (which also does the `component_path` → `(dir, stem)` parsing) and
/// `SessionService`'s batched pairing lookup (review fix a1: that caller
/// already has `dir`/`stem` — from [`paired_story_candidate_parts`] — and a
/// presence set it built ONCE from a batched, directory-scoped
/// `Repo::ls_tree_dirs` result covering several changed files at once, so it
/// calls this directly rather than going through [`find_paired_story_file`]
/// and re-deriving `(dir, stem)` from a path it already parsed). `present`
/// is expected to hold full, repository-relative paths (whatever a tree
/// listing returns), same convention as [`find_paired_story_file`]'s own
/// `tree_paths`.
pub(crate) fn first_present_paired_story(
    dir: &str,
    stem: &str,
    present: &HashSet<&str>,
) -> Option<String> {
    PAIRED_STORY_EXTENSION_PRIORITY.iter().find_map(|ext| {
        let candidate = if dir.is_empty() {
            format!("{stem}.stories.{ext}")
        } else {
            format!("{dir}/{stem}.stories.{ext}")
        };
        present.contains(candidate.as_str()).then_some(candidate)
    })
}

/// Finds `component_path`'s paired story file, if any, in `tree_paths` (a
/// directory listing covering its own directory — e.g. one side's
/// [`Repo::ls_tree_dirs`] result, or (in tests) a synthetic listing) —
/// docs/design.md §21 "コンポーネントとペアの story": same directory, same
/// basename, trying [`PAIRED_STORY_EXTENSION_PRIORITY`]'s extensions in
/// order and returning the first one actually present. `None` if
/// `component_path` isn't even [`is_paired_story_candidate`]-eligible, or no
/// candidate extension is present in `tree_paths` at all.
pub fn find_paired_story_file(tree_paths: &[String], component_path: &str) -> Option<String> {
    let (dir, stem) = paired_story_candidate_parts(component_path)?;
    let present: HashSet<&str> = tree_paths.iter().map(String::as_str).collect();
    first_present_paired_story(dir, stem, &present)
}

/// The REVERSE of [`find_paired_story_file`] (docs/design.md §21 review fix
/// a1/a3): given a story path (assumed [`is_story_file`]), the candidate
/// COMPONENT paths it could be paired with — `<dir>/<X>.<ext>` for each of
/// [`COMPONENT_EXTENSIONS`], `<X>` recovered by stripping the `.stories`
/// suffix off the story's own stem. Used by `SessionService::storybook_lookup`
/// to answer "is a NOT-in-diff story path some changed file's `stories_path`"
/// by checking simple string equality against the (already fetched, in
/// memory) change list — no git call at all for this step, only for the
/// single confirmation call once a candidate change is actually found (see
/// that method's own doc). Empty if `story_path`'s stem doesn't actually END
/// in `.stories` — [`is_story_file`] only requires `contains(".stories")`,
/// slightly looser than this reverse mapping can make sense of; nothing
/// coherent to reverse in that case, and forward pairing could never have
/// produced such a path to begin with (it always builds `<stem>.stories.<ext>`,
/// which always ends in `.stories.<ext>`).
pub(crate) fn candidate_component_paths(story_path: &str) -> Vec<String> {
    let filename = story_path.rsplit('/').next().unwrap_or(story_path);
    let Some((stem_with_stories, _ext)) = filename.rsplit_once('.') else {
        return Vec::new();
    };
    let Some(stem) = stem_with_stories.strip_suffix(".stories") else {
        return Vec::new();
    };
    let dir = parent_dir(story_path);
    COMPONENT_EXTENSIONS
        .iter()
        .map(|ext| {
            if dir.is_empty() {
                format!("{stem}.{ext}")
            } else {
                format!("{dir}/{stem}.{ext}")
            }
        })
        .collect()
}

/// If `path` is a `.storybook/main.<ext>` file (root-level or nested), the
/// directory it's a project root for — `""` for a root-level
/// `.storybook/main.ts`, `"apps/web"` for `apps/web/.storybook/main.ts`.
/// `None` for anything else (including a `.storybook/main.<ext>` whose
/// extension isn't one of [`CSF_EXTENSIONS`]).
fn storybook_main_project_dir(path: &str) -> Option<&str> {
    let (dir, filename) = match path.rsplit_once('/') {
        Some((dir, filename)) => (dir, filename),
        None => ("", path),
    };
    let project_dir = if dir == ".storybook" {
        ""
    } else {
        dir.strip_suffix("/.storybook")?
    };
    let ext = filename.strip_prefix("main.")?;
    CSF_EXTENSIONS.contains(&ext).then_some(project_dir)
}

/// Whether `dir` is `story_dir` itself or one of its ancestors (`""` is
/// everyone's ancestor, including the root itself).
fn is_ancestor_dir(dir: &str, story_dir: &str) -> bool {
    dir.is_empty() || story_dir == dir || story_dir.starts_with(&format!("{dir}/"))
}

/// Finds the Storybook project `story_path` belongs to, given `tree_paths`
/// (every file path in the commit's tree — [`Repo::ls_tree`]) —
/// docs/design.md §21 "プロジェクト": the directory of the
/// `<dir>/.storybook/main.<ext>` that is an ancestor of `story_path` and is
/// the DEEPEST such match. `None` if no `.storybook/main.<ext>` covers it
/// ("Storybook が無い" for that side).
pub fn find_storybook_project(tree_paths: &[String], story_path: &str) -> Option<String> {
    let story_dir = parent_dir(story_path);
    tree_paths
        .iter()
        .filter_map(|path| storybook_main_project_dir(path))
        .filter(|dir| is_ancestor_dir(dir, story_dir))
        .max_by_key(|dir| dir.len())
        .map(str::to_string)
}

/// A package manager `install` invocation for docs/design.md §21
/// "install" — [`tool_name`](InstallCommand::tool_name) +
/// [`trailing_args`](InstallCommand::trailing_args) is the exact argv
/// docs/design.md §21 specifies, no shell involved. Split (rather than one
/// flat `argv()`, this module's original shape) because [`real_install`]
/// needs the tool NAME on its own to resolve it properly on Windows
/// (review "m4") — see [`serpiff_lsp::resolve_plain_tool_command`]'s own
/// doc for why a bare name can't just be handed to
/// `std::process::Command::new` there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstallCommand {
    NpmCi,
    PnpmInstall,
    YarnInstall,
    BunInstall,
}

impl InstallCommand {
    /// The package manager's own program name, as it appears on `PATH` —
    /// what [`real_install`] resolves (via
    /// [`serpiff_lsp::resolve_tool_command`] for `npm`,
    /// [`serpiff_lsp::resolve_plain_tool_command`] for the other three).
    fn tool_name(self) -> &'static str {
        match self {
            InstallCommand::NpmCi => "npm",
            InstallCommand::PnpmInstall => "pnpm",
            InstallCommand::YarnInstall => "yarn",
            InstallCommand::BunInstall => "bun",
        }
    }

    /// The arguments docs/design.md §21 specifies, AFTER the resolved
    /// tool's own [`serpiff_lsp::ToolCommand::leading_args`] (empty on
    /// every platform but Windows `npm`, per that type's own doc).
    fn trailing_args(self) -> &'static [&'static str] {
        match self {
            InstallCommand::NpmCi => &["ci"],
            InstallCommand::PnpmInstall => &["install", "--frozen-lockfile"],
            // Yarn Berry accepts `--frozen-lockfile` too (docs/design.md
            // §21: `--immutable` would be the more idiomatic flag for
            // Berry specifically, but one shared flag for both Classic and
            // Berry is simpler and both actually support it).
            InstallCommand::YarnInstall => &["install", "--frozen-lockfile"],
            InstallCommand::BunInstall => &["install", "--frozen-lockfile"],
        }
    }
}

/// Lockfile names, in the priority order docs/design.md §21 "install"
/// specifies for when more than one exists in the same directory.
const LOCKFILE_PRIORITY: &[(&str, InstallCommand)] = &[
    ("package-lock.json", InstallCommand::NpmCi),
    ("pnpm-lock.yaml", InstallCommand::PnpmInstall),
    ("yarn.lock", InstallCommand::YarnInstall),
    ("bun.lock", InstallCommand::BunInstall),
    ("bun.lockb", InstallCommand::BunInstall),
];

/// Finds the directory to run `install` in and which command to run,
/// starting at `project_dir` and walking UP toward the repository root —
/// docs/design.md §21 "install": the first directory (searching upward)
/// that has ANY of [`LOCKFILE_PRIORITY`]'s lockfiles wins, using the
/// highest-priority one present at that directory if more than one is
/// there. `None` if no ancestor directory (including the root) has a
/// recognized lockfile at all ("no lockfile", per the design doc).
pub fn find_install(tree_paths: &[String], project_dir: &str) -> Option<(String, InstallCommand)> {
    let present: HashSet<&str> = tree_paths.iter().map(String::as_str).collect();
    let mut dir = project_dir;
    loop {
        for (name, command) in LOCKFILE_PRIORITY {
            let candidate = if dir.is_empty() {
                (*name).to_string()
            } else {
                format!("{dir}/{name}")
            };
            if present.contains(candidate.as_str()) {
                return Some((dir.to_string(), *command));
            }
        }
        if dir.is_empty() {
            return None;
        }
        dir = parent_dir(dir);
    }
}

/// The binary name [`find_storybook_bin`] looks for under a candidate
/// directory's `node_modules/.bin/` — docs/design.md §21 "build".
fn storybook_bin_name() -> &'static str {
    if cfg!(windows) {
        "storybook.cmd"
    } else {
        "storybook"
    }
}

/// Finds `node_modules/.bin/storybook` (`storybook.cmd` on Windows),
/// starting at `<worktree_root>/<project_dir>` and walking UP toward
/// `worktree_root` — docs/design.md §21 "build": "`<dir>` から上へ探した
/// 最初の `node_modules/.bin/storybook`". `None` if no ancestor directory
/// (including `worktree_root` itself) has one.
pub fn find_storybook_bin(worktree_root: &Path, project_dir: &str) -> Option<PathBuf> {
    let bin_name = storybook_bin_name();
    let mut dir = project_dir;
    loop {
        let candidate = worktree_root
            .join(dir)
            .join("node_modules")
            .join(".bin")
            .join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
        if dir.is_empty() {
            return None;
        }
        dir = parent_dir(dir);
    }
}

/// One `index.json` (Storybook's own build manifest) — docs/design.md §21
/// "実測": `{ v, entries: { <id>: { id, title, name, importPath,
/// exportName?, type } } }`.
///
/// `entries` is an [`IndexMap`], not a plain `HashMap` (review "m6"):
/// Storybook's own `index.json` entries are already in a meaningful order
/// (however it built them), and a `HashMap`'s iteration order is
/// per-instance random — since a fresh `IndexJson` is parsed on every
/// request ([`parse_index_json`]), that randomness meant `stories`
/// reshuffled on every single `GET`/`POST`. `IndexMap`'s `serde` support
/// inserts entries in the order they appear in the JSON object and
/// iterates them back out the same way, so [`pair_stories`]'s own
/// `order`/`story_entries` iteration is stable across requests.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IndexJson {
    pub v: u32,
    pub entries: IndexMap<String, IndexEntry>,
}

/// One `index.json` entry.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct IndexEntry {
    pub id: String,
    pub title: String,
    pub name: String,
    #[serde(rename = "importPath")]
    pub import_path: String,
    #[serde(rename = "exportName", default)]
    pub export_name: Option<String>,
    #[serde(rename = "type")]
    pub entry_type: String,
}

/// Parses a Storybook `index.json`'s bytes.
pub fn parse_index_json(bytes: &[u8]) -> serde_json::Result<IndexJson> {
    serde_json::from_slice(bytes)
}

/// One story, present on `base` and/or `head` — docs/design.md §21 "API"'s
/// `StoryPair`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StoryPair {
    pub id: String,
    pub title: String,
    pub name: String,
    pub base: bool,
    pub head: bool,
}

/// [`pair_stories`]'s result.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PairedStories {
    pub stories: Vec<StoryPair>,
    /// The base side's story file exists and its project built
    /// successfully, but no `index.json` entry has a matching `importPath`
    /// — docs/design.md §21 "対応づけ": "story ファイルがあるのに
    /// index.json に無い（main.ts の stories の glob に入っていない）".
    pub missing_in_index_base: bool,
    /// Same as `missing_in_index_base`, for the head side.
    pub missing_in_index_head: bool,
}

/// Turns a repo-relative story path (`StorybookSide::story_path`'s own
/// convention — same as `ChangedFile::path`) into the `./`-prefixed,
/// PROJECT-relative form `index.json`'s own `importPath` uses —
/// docs/design.md §21 "実測": "`importPath` は Storybook を起動した
/// ディレクトリ（プロジェクト）からの相対で `./` 始まり". `None` if
/// `repo_relative_path` isn't actually under `project_dir` (shouldn't
/// happen given [`find_storybook_project`]'s own ancestor guarantee, but
/// this is cheap enough to check rather than assume).
pub fn import_path(project_dir: &str, repo_relative_path: &str) -> Option<String> {
    let relative = if project_dir.is_empty() {
        repo_relative_path
    } else {
        repo_relative_path
            .strip_prefix(project_dir)?
            .strip_prefix('/')?
    };
    Some(format!("./{relative}"))
}

/// Entries of `index` whose `importPath` matches `import_path` (already in
/// `index.json`'s own `./`-prefixed, project-relative form — see
/// [`import_path`]) and whose `type` is `"story"` (`type: "docs"` entries
/// are never shown — docs/design.md §21 "実測").
fn story_entries<'a>(index: &'a IndexJson, import_path: &str) -> Vec<&'a IndexEntry> {
    index
        .entries
        .values()
        .filter(|e| e.entry_type == "story" && e.import_path == import_path)
        .collect()
}

/// Pairs up base/head stories for one story file — docs/design.md §21
/// "対応づけ". `base`/`head` are `Some((index, import_path))` only when that
/// side is actually ready (its Storybook build succeeded) AND the story
/// file exists at that revision (a renamed file's base side uses its OLD
/// path, per the design doc — the caller resolves that, not this
/// function); `import_path` must already be in `index.json`'s own
/// `./`-prefixed, project-relative form (see [`import_path`] — NOT the
/// plain repo-relative path `StorybookSide::story_path` carries). `None`
/// otherwise (side not ready yet, or the file doesn't exist there at all,
/// e.g. an added/deleted file). Entries are matched by
/// `id` (a base-only or head-only story appears with just that side's flag
/// set), and returned in the order they were first seen (base's own
/// `index.json` order, then any head-only ones in head's order).
pub fn pair_stories(
    base: Option<(&IndexJson, &str)>,
    head: Option<(&IndexJson, &str)>,
) -> PairedStories {
    let base_entries = base.map(|(index, path)| story_entries(index, path));
    let head_entries = head.map(|(index, path)| story_entries(index, path));

    let mut order: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, StoryPair> = HashMap::new();
    if let Some(entries) = &base_entries {
        for e in entries {
            order.push(e.id.clone());
            by_id.insert(
                e.id.clone(),
                StoryPair {
                    id: e.id.clone(),
                    title: e.title.clone(),
                    name: e.name.clone(),
                    base: true,
                    head: false,
                },
            );
        }
    }
    if let Some(entries) = &head_entries {
        for e in entries {
            by_id
                .entry(e.id.clone())
                .and_modify(|pair| pair.head = true)
                .or_insert_with(|| {
                    order.push(e.id.clone());
                    StoryPair {
                        id: e.id.clone(),
                        title: e.title.clone(),
                        name: e.name.clone(),
                        base: false,
                        head: true,
                    }
                });
        }
    }
    let stories = order
        .into_iter()
        .filter_map(|id| by_id.remove(&id))
        .collect();

    PairedStories {
        stories,
        missing_in_index_base: base_entries.is_some_and(|e| e.is_empty()),
        missing_in_index_head: head_entries.is_some_and(|e| e.is_empty()),
    }
}

/// A short, filesystem-safe stand-in for `project_dir` in a cache path
/// (docs/design.md §21 "キャッシュ": `<project の hash>`) — a hex prefix of
/// its content hash, so two different projects built at the same commit
/// (a monorepo with more than one Storybook) never collide, without
/// putting an arbitrarily deep/character-laden path into a directory name.
fn project_hash(project_dir: &str) -> String {
    crate::hash::content_hash(project_dir.as_bytes())[..16].to_string()
}

/// The cache directory a successful build's output lives in —
/// docs/design.md §21 "キャッシュ": `<storybook_root>/<repo_id>/<commit
/// sha>/<project の hash>/out`. The build is considered done iff
/// `cache_out_dir(...).join("index.json")` exists.
pub fn cache_out_dir(
    storybook_root: &Path,
    repo_id: RepoId,
    sha: &Sha,
    project_dir: &str,
) -> PathBuf {
    storybook_root
        .join(repo_id.0.to_string())
        .join(sha.as_ref())
        .join(project_hash(project_dir))
        .join("out")
}

/// Where [`run_build`] creates its temporary detached worktrees —
/// docs/design.md §21 "ビルドはセッションの worktree で行わない": under the
/// build work directory itself, never inside a reviewed repository.
pub fn tmp_worktree_root(storybook_root: &Path) -> PathBuf {
    storybook_root.join("tmp")
}

/// Combined `install` + `build` timeout — docs/design.md §21 "子プロセスは
/// §17 の process::command で作る". "install + build の合計に 10 分の
/// タイムアウト".
const BUILD_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Env vars every `storybook build` invocation gets — docs/design.md §21
/// "build".
const STORYBOOK_BUILD_ENV: &[(&str, &str)] = &[("STORYBOOK_DISABLE_TELEMETRY", "1"), ("CI", "1")];

/// The most a build's captured output keeps — same convention as
/// `serpiff-server`'s `routes::lsp_install` tail (last N lines, further
/// capped at N bytes, keeping the END of both).
const LOG_TAIL_MAX_LINES: usize = 20;
const LOG_TAIL_MAX_BYTES: usize = 4096;

/// Inputs to [`run_build`]: everything it needs to build one (repo, commit,
/// project)'s Storybook once, decided by the caller (the server's build
/// queue — docs/design.md §21's "待ち行列") before this ever spawns
/// anything.
#[derive(Debug, Clone)]
pub struct BuildRequest {
    /// The repository's own clone (never a worktree) — passed to
    /// [`Repo::open`].
    pub repo_path: PathBuf,
    /// The commit to build.
    pub sha: Sha,
    /// The Storybook project's directory, relative to the repository root
    /// (`""` for the root itself) — see [`find_storybook_project`].
    pub project_dir: String,
    /// Where to leave the build's static output — see [`cache_out_dir`].
    /// Success is `out_dir.join("index.json")` existing. [`run_build`]
    /// never writes here directly — it builds into a staging directory
    /// first and only renames it here once verified complete (review
    /// "m2").
    pub out_dir: PathBuf,
    /// Where to create the temporary detached worktree — see
    /// [`tmp_worktree_root`]. Removed again once this function returns,
    /// success or failure (review "n1": via a `Drop` guard, so a panic
    /// mid-build doesn't leak it either).
    pub tmp_root: PathBuf,
    /// Checked between polling ticks of every subprocess wait, and once
    /// before each step starts — set by the server when it's shutting down
    /// (review "m5"): `serpiffd serve`'s own process group isn't the
    /// build's (see [`serpiff_lsp::process_tree::isolate_process_tree_std`]),
    /// so ctrl-c never reaches `npm`/`storybook build` on its own, and
    /// without this a shutdown would otherwise wait out the rest of
    /// [`BUILD_TIMEOUT`] (up to 10 minutes) before the process could exit.
    pub cancelled: Arc<AtomicBool>,
}

/// The result of a completed build attempt (not a `Result` — a build that
/// simply produced no working Storybook, e.g. no lockfile, is reported
/// through `ok: false`, not this function's own `Err`, which is reserved
/// for a `git`/filesystem failure the caller couldn't have anticipated —
/// see [`run_build`]'s own doc).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildOutcome {
    pub ok: bool,
    /// Empty when `ok`. Otherwise the reason: "no lockfile", "storybook
    /// binary not found", or the failed subprocess's own captured output
    /// tail.
    pub log_tail: String,
}

/// A random, filesystem-safe subdirectory name for a temporary worktree —
/// collision-proof enough for this purpose (a build queue never runs two
/// builds at once — docs/design.md §21 "同時に走るビルドは全体で 1 つ" —
/// but a stale leftover from a killed process could still be sitting
/// there).
fn random_worktree_name() -> String {
    let mut bytes = [0u8; 16];
    // `getrandom` failing here (see `crates/app`'s own `generate_token` for
    // why this crate, not `rand`) would mean the whole machine's entropy
    // source is broken — nothing sensible to do differently than to fall
    // back to something still unique-enough (the current time) rather than
    // panic a build queue over it.
    if getrandom::fill(&mut bytes).is_err() {
        return format!(
            "{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        );
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Canonicalizes `path` for later comparison against a path `git worktree`
/// itself recorded. On Unix this resolves symlinks (a `TMPDIR`-derived path
/// commonly being `/var/...` → `/private/var/...` on macOS); falls back to
/// `path` unchanged when it cannot be canonicalized (the directory not
/// existing yet, say).
///
/// On Windows the path is resolved too, so a short `RUNNER~1` form of a
/// directory (what `%TEMP%` may hold) compares equal to the long name git
/// records. `std::fs::canonicalize` there returns a `\\?\`-prefixed path,
/// which git does not print and `starts_with` would never match, so the prefix
/// is dropped again. A path that does not exist yet is resolved through its
/// nearest existing ancestor.
pub(crate) fn canonicalize_for_worktree_compare(path: &Path) -> PathBuf {
    if cfg!(windows) {
        return canonicalize_plain_windows(path);
    }
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// [`canonicalize_for_worktree_compare`] on Windows (a plain function, so it is
/// compiled on every OS). `dunce` drops the `\\?\` prefix only when that is
/// safe (a `\\?\UNC\` path becomes `\\server\share`; a reserved name or a
/// path that is too long keeps it).
fn canonicalize_plain_windows(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut at = path;
    loop {
        if let Ok(real) = dunce::canonicalize(at) {
            let mut out = real;
            out.extend(rest.iter().rev());
            return out;
        }
        match (at.parent(), at.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name);
                at = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// Runs `req`'s `install` step for real — [`run_build`]'s production
/// entry point. Resolves the package manager itself first (review "m4"):
/// `npm` via [`serpiff_lsp::resolve_tool_command`] (the same Windows
/// `npm.cmd`→`node.exe`+`npm-cli.js` resolution `routes::lsp_install`'s own
/// real installs use, including its Issue #1667 fallback to `npm.cmd`'s
/// own full path when no directly-runnable form is found), `pnpm`/`yarn`/`bun` via
/// [`serpiff_lsp::resolve_plain_tool_command`] (simpler — see that
/// function's own doc for why). On every non-Windows platform both just
/// resolve to the plain name found on `PATH`. A resolution failure (`npm`
/// only — the other three are infallible, falling back to the bare name)
/// is reported the same way any other install failure is, without ever
/// spawning anything.
fn real_install(
    cwd: &Path,
    command: InstallCommand,
    cancelled: &AtomicBool,
    timeout: Duration,
) -> RunOutcome {
    let tool_name = command.tool_name();
    let resolved = if tool_name == "npm" {
        match serpiff_lsp::resolve_tool_command("npm") {
            Ok(resolved) => resolved,
            Err(e) => {
                return RunOutcome {
                    ok: false,
                    output_tail: e,
                };
            }
        }
    } else {
        serpiff_lsp::resolve_plain_tool_command(tool_name)
    };
    let program = resolved.program.to_string_lossy().into_owned();
    let mut args: Vec<&str> = resolved.leading_args.iter().map(String::as_str).collect();
    args.extend(command.trailing_args());
    run_subprocess(cwd, &program, &args, &[], cancelled, timeout)
}

/// Builds one (repo, commit, project)'s Storybook: a temporary detached
/// worktree, `install`, `build`, then discards the worktree either way —
/// docs/design.md §21 "ビルドはセッションの worktree で行わない". Only
/// `Err` for a failure the caller genuinely couldn't have expected (`git`
/// itself failing to open the repo or create the worktree, a filesystem
/// error creating a staging directory) — an ordinary "this PR's Storybook
/// doesn't build" (no lockfile, no `storybook` binary, a non-zero exit, a
/// timeout, a cancellation) is `Ok(BuildOutcome { ok: false, .. })`, since
/// the caller's job (the server's build queue) is to cache and report that
/// outcome, not treat it as its own operational failure.
pub fn run_build(req: &BuildRequest) -> Result<BuildOutcome> {
    run_build_with(req, real_install)
}

/// [`run_build`]'s logic with the `install` step injected as `install` —
/// this module's own tests pass a fake closure that leaves behind a fake
/// `node_modules/.bin/storybook` script instead of running a real package
/// manager (docs/design.md §1: no real npm/network call in tests). The
/// `build` step itself is never injected: it's always the real
/// [`run_subprocess`], spawning whatever `find_storybook_bin` found on
/// disk — which in a test is that same fake script (a real, but
/// trivial, `cfg(unix)` shell script that just writes `index.json`), so
/// the actual subprocess-spawning/timeout/output-capture code is still
/// exercised for real.
fn run_build_with(
    req: &BuildRequest,
    install: impl FnOnce(&Path, InstallCommand, &AtomicBool, Duration) -> RunOutcome,
) -> Result<BuildOutcome> {
    // Review "a1": checked BEFORE any of the actual work below (opening the
    // repo, creating a worktree — a full checkout of every file at `sha`).
    // The server's own worker loop already skips a job it finds cancelled
    // before ever calling this function at all; this is the second half of
    // that fix, for the (necessarily real, if narrow) race between the
    // worker's own check and this function actually starting to run on a
    // `spawn_blocking` thread.
    if req.cancelled.load(Ordering::Relaxed) {
        return Ok(BuildOutcome {
            ok: false,
            log_tail: "cancelled (server shutting down)".to_string(),
        });
    }
    let repo = Repo::open(&req.repo_path)?;
    std::fs::create_dir_all(&req.tmp_root)?;
    // Canonicalized before joining the random name: on macOS in particular,
    // a `TMPDIR`-derived path is commonly a symlink (`/var/...` →
    // `/private/var/...`), and `git worktree add` records whatever path it
    // was given verbatim — resolving it here means the path this process
    // later compares against in `cleanup_orphaned_worktree_registrations`
    // (which canonicalizes `storybook_root` the same way) actually matches
    // what git recorded, instead of missing by exactly that symlink prefix.
    // On Windows the same call resolves a short name (`RUNNER~1`) to the long
    // one git records; see [`canonicalize_for_worktree_compare`]'s own doc.
    let tmp_root = canonicalize_for_worktree_compare(&req.tmp_root);
    let worktree_dir = tmp_root.join(random_worktree_name());
    repo.worktree_add_detached(&worktree_dir, &req.sha)?;

    // Torn down on every exit path from this function, including a panic
    // unwinding out of `build_in_worktree` below (review "n1") — see the
    // guard's own doc for the fallback it uses if `worktree_remove` itself
    // fails.
    let _cleanup = WorktreeCleanupGuard {
        repo: &repo,
        path: worktree_dir.clone(),
    };

    build_in_worktree(&repo, &worktree_dir, req, install)
}

/// [`run_build_with`]'s temporary-worktree cleanup, as a `Drop` guard
/// (review "n1") rather than an explicit call after `build_in_worktree`
/// returns — a panic partway through it (a bug, an unexpected `.unwrap()`)
/// would otherwise skip that call and leak both the checkout directory and
/// its `git worktree` registration.
struct WorktreeCleanupGuard<'a> {
    repo: &'a Repo,
    path: PathBuf,
}

impl Drop for WorktreeCleanupGuard<'_> {
    fn drop(&mut self) {
        // The common case: a clean `git worktree remove --force`, which
        // deletes the checkout directory AND drops its own registration in
        // one step. Only if that itself fails (the directory already gone
        // by some other means, say) do we fall back to doing both halves
        // ourselves — `remove_dir_all` for the directory, and
        // `remove_worktree_registration` for JUST this one worktree's own
        // admin entry, never a blanket `git worktree prune` (review "m7" —
        // see that method's own doc for why that would be unsafe here).
        if self.repo.worktree_remove(&self.path).is_err() {
            let _ = std::fs::remove_dir_all(&self.path);
            let _ = self.repo.remove_worktree_registration(&self.path);
        }
    }
}

/// The actual install → find binary → build pipeline, run inside
/// `worktree_dir` — split out from [`run_build_with`] so that function's
/// own worktree cleanup runs regardless of which step below returns early.
fn build_in_worktree(
    repo: &Repo,
    worktree_dir: &Path,
    req: &BuildRequest,
    install: impl FnOnce(&Path, InstallCommand, &AtomicBool, Duration) -> RunOutcome,
) -> Result<BuildOutcome> {
    let start = Instant::now();
    let tree_paths = repo.ls_tree(&req.sha)?;

    let Some((install_dir, command)) = find_install(&tree_paths, &req.project_dir) else {
        return Ok(BuildOutcome {
            ok: false,
            log_tail: "no lockfile".to_string(),
        });
    };

    let remaining = BUILD_TIMEOUT.saturating_sub(start.elapsed());
    let install_cwd = worktree_dir.join(&install_dir);
    let install_result = install(&install_cwd, command, &req.cancelled, remaining);
    if !install_result.ok {
        return Ok(BuildOutcome {
            ok: false,
            log_tail: install_result.output_tail,
        });
    }

    let Some(bin) = find_storybook_bin(worktree_dir, &req.project_dir) else {
        return Ok(BuildOutcome {
            ok: false,
            log_tail: "storybook binary not found (node_modules/.bin/storybook)".to_string(),
        });
    };

    // Builds into a STAGING directory first, publishing it to `out_dir`
    // only via an atomic rename once fully verified — review "m2": writing
    // straight into `out_dir` (the old behavior) meant a concurrent `GET`
    // could observe a partially-written `index.json` as `ready`, and a
    // failed attempt left whatever partial output it produced sitting in
    // `out_dir` forever (a retry's own `storybook build` invocation would
    // then run against a directory that already had unrelated leftovers in
    // it). `StagingDirGuard` removes the staging directory on every exit
    // path (including a successful one, where the rename has already moved
    // it away — a no-op `remove_dir_all` on a path that no longer exists).
    let staging_dir = staging_dir_for(&req.out_dir);
    let _staging_guard = StagingDirGuard(staging_dir.clone());
    std::fs::create_dir_all(&staging_dir)?;

    let build_cwd = worktree_dir.join(&req.project_dir);
    let staging_dir_str = staging_dir.to_string_lossy().into_owned();
    let remaining = BUILD_TIMEOUT.saturating_sub(start.elapsed());
    let bin_str = bin.to_string_lossy().into_owned();
    let build_result = run_subprocess(
        &build_cwd,
        &bin_str,
        &["build", "--output-dir", &staging_dir_str, "--quiet"],
        STORYBOOK_BUILD_ENV,
        &req.cancelled,
        remaining,
    );
    if !build_result.ok {
        return Ok(BuildOutcome {
            ok: false,
            log_tail: build_result.output_tail,
        });
    }

    if !staging_dir.join("index.json").is_file() {
        return Ok(BuildOutcome {
            ok: false,
            log_tail: "storybook build exited 0 but did not produce index.json".to_string(),
        });
    }

    if let Some(parent) = req.out_dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // Defensive: `out_dir` should never already exist here (the server's
    // own `StorybookRegistry::enqueue` — review "m1" — never queues a key
    // whose `out_dir/index.json` already exists), but `std::fs::rename`
    // onto a non-empty existing directory fails on every platform this
    // runs on, and a stale, incomplete `out_dir` from code that predates
    // this staging scheme is exactly the kind of thing worth tolerating
    // rather than erroring out over.
    let _ = std::fs::remove_dir_all(&req.out_dir);
    std::fs::rename(&staging_dir, &req.out_dir)?;

    Ok(BuildOutcome {
        ok: true,
        log_tail: String::new(),
    })
}

/// The staging directory [`build_in_worktree`] builds into before
/// atomically publishing to `out_dir` — a sibling of `out_dir` (same
/// parent, so the final `std::fs::rename` is same-filesystem and so
/// genuinely atomic) named after it plus a random suffix, so concurrent or
/// leftover staging directories from different attempts never collide.
fn staging_dir_for(out_dir: &Path) -> PathBuf {
    let name = out_dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "out".to_string());
    let parent = out_dir.parent().unwrap_or(out_dir);
    parent.join(format!("{name}.partial-{}", random_worktree_name()))
}

/// Removes its own directory on drop — [`build_in_worktree`]'s own staging
/// output directory (review "m2"). Best-effort: an already-gone path
/// (the normal case, once the build's own success path has renamed it
/// away) is not an error worth reporting.
struct StagingDirGuard(PathBuf);

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// One subprocess's outcome, as [`run_subprocess`] reports it.
struct RunOutcome {
    ok: bool,
    output_tail: String,
}

/// How the wait loop in [`run_subprocess`] stopped waiting.
enum WaitOutcome {
    Exited(std::process::ExitStatus),
    TimedOut,
    Cancelled,
    /// `Child::try_wait` itself returned `Err` — reported as its own
    /// distinct failure (review "m8"), not folded into `TimedOut` (the
    /// original code's `Err(_) => break None` did, indistinguishably from
    /// an actual timeout, which would have shown a misleading "did not
    /// finish within ..." message for a completely different failure).
    WaitError(std::io::Error),
}

/// How long [`run_subprocess`] waits for its reader threads to finish
/// delivering the captured stdout/stderr, AFTER already killing the whole
/// process tree — review "m3": a grandchild process that inherited the
/// output pipes (a background watcher an install script spawned, say) can
/// keep them open past the main child's own exit, which would otherwise
/// make `JoinHandle::join()` block forever. [`serpiff_lsp::process_tree::ProcessTreeGuard::kill`]
/// should already have reaped everything in the same process group by the
/// time this is waited on, so this is a safety margin, not the expected
/// path.
const OUTPUT_DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// Runs `program args...` (no shell) in `cwd` with `envs` added, waiting up
/// to `timeout` — a fully synchronous twin of `serpiff-server`'s
/// `routes::lsp_install::spawn_and_wait` (docs/design.md §1: core is a
/// synchronous API, so this can't just `tokio::time::timeout` the way that
/// one does). Captures combined stdout+stderr on background threads,
/// received back over a channel with [`OUTPUT_DRAIN_TIMEOUT`] rather than a
/// plain (unbounded) `JoinHandle::join()` (review "m3" — see
/// [`OUTPUT_DRAIN_TIMEOUT`]'s own doc). Kills the WHOLE process tree
/// ([`serpiff_lsp::process_tree`]) once the wait loop stops for ANY reason
/// — a clean exit, a timeout, or `cancelled` — not just on timeout (review
/// "m3": a clean exit can still leave a grandchild running). `cancelled` is
/// polled on every iteration of the wait loop, same as the deadline (review
/// "m5").
fn run_subprocess(
    cwd: &Path,
    program: &str,
    args: &[&str],
    envs: &[(&str, &str)],
    cancelled: &AtomicBool,
    timeout: Duration,
) -> RunOutcome {
    if timeout.is_zero() {
        return RunOutcome {
            ok: false,
            output_tail: "timed out before this step could start".to_string(),
        };
    }
    if cancelled.load(Ordering::Relaxed) {
        return RunOutcome {
            ok: false,
            output_tail: "cancelled (server shutting down)".to_string(),
        };
    }

    let mut command = serpiff_lsp::process::command(program);
    command
        .current_dir(cwd)
        .args(args)
        .envs(envs.iter().copied())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    serpiff_lsp::process_tree::isolate_process_tree_std(&mut command);

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            return RunOutcome {
                ok: false,
                output_tail: format!("failed to start `{program}`: {e}"),
            };
        }
    };
    let guard = serpiff_lsp::process_tree::ProcessTreeGuard::new_std(&child);

    let mut stdout = child.stdout.take().expect("stdout was piped");
    let mut stderr = child.stderr.take().expect("stderr was piped");
    let (stdout_tx, stdout_rx) = std_mpsc::channel();
    let (stderr_tx, stderr_rx) = std_mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = stdout_tx.send(buf);
    });
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf);
        let _ = stderr_tx.send(buf);
    });

    let deadline = Instant::now() + timeout;
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(status)) => break WaitOutcome::Exited(status),
            Ok(None) => {}
            Err(e) => break WaitOutcome::WaitError(e),
        }
        if cancelled.load(Ordering::Relaxed) {
            break WaitOutcome::Cancelled;
        }
        if Instant::now() >= deadline {
            break WaitOutcome::TimedOut;
        }
        std::thread::sleep(Duration::from_millis(50));
    };

    // Always kill the whole tree once we've stopped waiting on it — even a
    // clean exit can leave a grandchild (a background watcher an install
    // script spawned, say) holding the stdout/stderr pipes open, which
    // would otherwise make the reads below block forever (review "m3").
    // Idempotent either way — see `ProcessTreeGuard::kill`'s own doc.
    guard.kill();
    // Reaps the process so it doesn't linger as a zombie — a no-op if
    // `try_wait` above already reaped it.
    let _ = child.wait();

    let stdout_buf = stdout_rx
        .recv_timeout(OUTPUT_DRAIN_TIMEOUT)
        .unwrap_or_default();
    let stderr_buf = stderr_rx
        .recv_timeout(OUTPUT_DRAIN_TIMEOUT)
        .unwrap_or_default();
    let combined = combine_output(&stdout_buf, &stderr_buf);
    let output_tail = tail(&combined, LOG_TAIL_MAX_LINES, LOG_TAIL_MAX_BYTES);

    match outcome {
        WaitOutcome::Exited(status) => RunOutcome {
            ok: status.success(),
            output_tail,
        },
        WaitOutcome::TimedOut => RunOutcome {
            ok: false,
            output_tail: format!(
                "`{program}` did not finish within {timeout:?} — its whole process tree was killed\n{output_tail}"
            ),
        },
        WaitOutcome::Cancelled => RunOutcome {
            ok: false,
            output_tail: format!("cancelled (server shutting down)\n{output_tail}"),
        },
        WaitOutcome::WaitError(e) => RunOutcome {
            ok: false,
            output_tail: format!("failed while waiting for `{program}`: {e}\n{output_tail}"),
        },
    }
}

/// Same convention as `serpiff-server`'s `routes::lsp_install::combine_output`.
fn combine_output(stdout: &[u8], stderr: &[u8]) -> String {
    let stdout = String::from_utf8_lossy(stdout);
    let stderr = String::from_utf8_lossy(stderr);
    if stderr.is_empty() {
        stdout.into_owned()
    } else if stdout.is_empty() {
        stderr.into_owned()
    } else {
        format!("{stdout}\n{stderr}")
    }
}

/// Same convention as `serpiff-server`'s `routes::lsp_install::tail`: the
/// last `max_lines` lines, further capped at `max_bytes` (keeping the END
/// in both cases), cut only on a `char` boundary.
fn tail(output: &str, max_lines: usize, max_bytes: usize) -> String {
    let lines: Vec<&str> = output.lines().collect();
    let start = lines.len().saturating_sub(max_lines);
    let joined = lines[start..].join("\n");
    if joined.len() <= max_bytes {
        return joined;
    }
    let mut byte_start = joined.len() - max_bytes;
    while byte_start < joined.len() && !joined.is_char_boundary(byte_start) {
        byte_start += 1;
    }
    joined[byte_start..].to_string()
}

/// Deletes every `<storybook_root>/<repo_id>/<sha>` cache directory whose
/// `sha` is not in `referenced` (merge-base/head shas across every LIVE
/// session of this repo, PLUS any key the caller's own build queue reports
/// as currently in flight — docs/design.md §21 "片付け", review "n2": a
/// build that's actively writing into that very directory's staging
/// subdirectory must never have its parent yanked out from under it).
/// Best-effort: an individual directory removal failure is logged and
/// skipped rather than propagated — one unremovable leftover must not stop
/// every other repo's cleanup from running (the caller loops over every
/// registered repo).
///
/// Deliberately does NOT touch `git worktree` registrations at all any
/// more (review "m7") — see [`cleanup_orphaned_worktree_registrations`],
/// which is safe to call ONLY at startup, for why that's now a separate
/// function instead of folded into this one (this one also runs on every
/// session deletion, when a build could be in flight).
pub fn cleanup_repo_cache(storybook_root: &Path, repo_id: RepoId, referenced: &HashSet<Sha>) {
    let repo_dir = storybook_root.join(repo_id.0.to_string());
    match std::fs::read_dir(&repo_dir) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let keep = name
                    .to_str()
                    .and_then(|s| s.parse::<Sha>().ok())
                    .is_some_and(|sha| referenced.contains(&sha));
                if !keep && let Err(e) = std::fs::remove_dir_all(entry.path()) {
                    tracing::warn!(
                        path = %entry.path().display(),
                        error = %e,
                        "failed to remove an unreferenced storybook cache directory"
                    );
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            tracing::warn!(
                path = %repo_dir.display(),
                error = %e,
                "failed to list storybook cache directory for cleanup"
            );
        }
    }
}

/// Removes every `git worktree` registration under `repo_path` whose
/// checkout path is inside `tmp_worktree_root(storybook_root)` — the
/// targeted, startup-only replacement for a blanket `git worktree prune`
/// (docs/design.md §21 "片付け", review "m7"; see
/// [`Repo::remove_worktree_registrations_under`]'s own doc for the §1
/// hazard a blanket prune has that this avoids).
///
/// **Only ever call this at server startup**, immediately after
/// [`wipe_tmp_root`] (which must run first: this only drops the git-level
/// REGISTRATION, not any directory still on disk — if a checkout were
/// still physically present when this ran, `git worktree remove` would be
/// the correct tool, not this). Never call it on session deletion: unlike
/// [`cleanup_repo_cache`] (also called then), a build could genuinely be
/// in flight in its own temporary worktree at that moment, and this
/// function has no way to know which registrations are safe to drop and
/// which are the currently-active one.
pub fn cleanup_orphaned_worktree_registrations(repo_path: &Path, storybook_root: &Path) {
    // Canonicalized for the same reason `run_build_with` itself
    // canonicalizes before creating a worktree (see that function's own
    // doc and [`canonicalize_for_worktree_compare`]'s): a `TMPDIR`-derived
    // path is commonly a symlink on macOS, and `git worktree add` recorded
    // whatever path it was actually given. `storybook_root` itself should
    // still exist even right after `wipe_tmp_root` (that only removes ITS
    // OWN `tmp` subdirectory) — falling back to the uncanonicalized form
    // only matters on a brand-new install where `storybook_root` doesn't
    // exist at all yet, in which case there's nothing registered to find
    // anyway.
    let storybook_root = canonicalize_for_worktree_compare(storybook_root);
    let tmp_root = tmp_worktree_root(&storybook_root);
    match Repo::open(repo_path) {
        Ok(repo) => {
            if let Err(e) = repo.remove_worktree_registrations_under(&tmp_root) {
                tracing::warn!(
                    repo = %repo_path.display(),
                    error = %e,
                    "failed to clean up orphaned storybook worktree registrations"
                );
            }
        }
        Err(e) => {
            tracing::warn!(repo = %repo_path.display(), error = %e, "failed to open repo for storybook cleanup");
        }
    }
}

/// Wipes `<storybook_root>/tmp` outright — meant to be called once, at
/// server startup only (docs/design.md §21 "片付け"'s "起動時"): every
/// temporary build worktree under it is either already removed (the normal
/// path, [`run_build_with`]'s own cleanup) or definitely orphaned (this
/// process wasn't running a build a moment ago), so unlike
/// [`cleanup_repo_cache`] there's no live-session set to check against —
/// anything found here is stale by construction. Never call this while a
/// build could be in flight (mid-run) — see [`tmp_worktree_root`]'s own doc
/// for why the same directory holds every repo's temporary worktrees.
pub fn wipe_tmp_root(storybook_root: &Path) {
    let tmp_root = tmp_worktree_root(storybook_root);
    if let Err(e) = std::fs::remove_dir_all(&tmp_root)
        && e.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(path = %tmp_root.display(), error = %e, "failed to wipe storybook tmp root at startup");
    }
}

/// Removes every stray `out.partial-*` staging directory anywhere under
/// `storybook_root` (review "b5") — a build's own `StagingDirGuard` always
/// removes its staging directory when `run_build` returns, success or
/// failure, so the only way one of these survives is the whole `serpiff
/// serve` PROCESS dying mid-build (killed, crashed) before that `Drop` ever
/// ran. Meant to be called once, at server startup only, same reasoning as
/// [`wipe_tmp_root`] (nothing can legitimately be mid-build yet). Walks a
/// fixed, generous depth under `storybook_root` (deep enough for
/// `<repo_id>/<sha>/<project_hash>/out.partial-*`, per [`cache_out_dir`]'s
/// own layout) rather than hardcoding that exact shape, so this doesn't
/// silently stop working if that layout ever grows another level; never
/// descends into `tmp` (handled by [`wipe_tmp_root`] instead, wholesale).
pub fn wipe_stale_staging_dirs(storybook_root: &Path) {
    const MAX_DEPTH: u32 = 4;
    fn walk(dir: &Path, remaining_depth: u32) {
        if remaining_depth == 0 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("out.partial-") {
                if let Err(e) = std::fs::remove_dir_all(&path) {
                    tracing::warn!(path = %path.display(), error = %e, "failed to remove a stale storybook staging directory at startup");
                }
            } else if name != "tmp" {
                walk(&path, remaining_depth - 1);
            }
        }
    }
    walk(storybook_root, MAX_DEPTH);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_util::{commit_all, init_repo, write_file};

    // -- is_story_file -------------------------------------------------

    #[test]
    fn is_story_file_accepts_every_csf_extension() {
        for ext in CSF_EXTENSIONS {
            assert!(is_story_file(&format!("src/Button.stories.{ext}")), "{ext}");
        }
    }

    #[test]
    fn is_story_file_rejects_mdx_and_non_story_files() {
        assert!(!is_story_file("src/Button.stories.mdx"));
        assert!(!is_story_file("src/Button.tsx"));
        assert!(!is_story_file("src/stories.ts"));
    }

    #[test]
    fn is_story_file_matches_regardless_of_directory() {
        assert!(is_story_file("apps/web/src/components/Button.stories.tsx"));
    }

    // -- find_storybook_project -----------------------------------------

    #[test]
    fn find_storybook_project_finds_a_root_level_project() {
        let tree = vec![
            ".storybook/main.ts".to_string(),
            "src/Button.stories.tsx".to_string(),
        ];
        assert_eq!(
            find_storybook_project(&tree, "src/Button.stories.tsx"),
            Some("".to_string())
        );
    }

    #[test]
    fn find_storybook_project_finds_a_nested_project() {
        let tree = vec![
            "apps/web/.storybook/main.ts".to_string(),
            "apps/web/src/Button.stories.tsx".to_string(),
        ];
        assert_eq!(
            find_storybook_project(&tree, "apps/web/src/Button.stories.tsx"),
            Some("apps/web".to_string())
        );
    }

    #[test]
    fn find_storybook_project_picks_the_deepest_ancestor_in_a_monorepo() {
        let tree = vec![
            ".storybook/main.ts".to_string(),
            "apps/web/.storybook/main.ts".to_string(),
            "apps/web/src/Button.stories.tsx".to_string(),
        ];
        assert_eq!(
            find_storybook_project(&tree, "apps/web/src/Button.stories.tsx"),
            Some("apps/web".to_string())
        );
    }

    #[test]
    fn find_storybook_project_none_when_no_project_covers_the_story() {
        let tree = vec![
            "apps/other/.storybook/main.ts".to_string(),
            "apps/web/src/Button.stories.tsx".to_string(),
        ];
        assert_eq!(
            find_storybook_project(&tree, "apps/web/src/Button.stories.tsx"),
            None
        );
    }

    #[test]
    fn find_storybook_project_ignores_a_main_file_with_an_unrecognized_extension() {
        let tree = vec![
            ".storybook/main.json".to_string(),
            "src/Button.stories.tsx".to_string(),
        ];
        assert_eq!(
            find_storybook_project(&tree, "src/Button.stories.tsx"),
            None
        );
    }

    #[test]
    fn find_storybook_project_does_not_treat_a_sibling_directory_as_covered() {
        // "apps/web-admin" must not be treated as a descendant of "apps/web".
        let tree = vec![
            "apps/web/.storybook/main.ts".to_string(),
            "apps/web-admin/src/Button.stories.tsx".to_string(),
        ];
        assert_eq!(
            find_storybook_project(&tree, "apps/web-admin/src/Button.stories.tsx"),
            None
        );
    }

    // -- paired story pairing (docs/design.md §21 "コンポーネントとペアの
    // story", implementation stage 3) ------------------------------------

    #[test]
    fn is_paired_story_candidate_accepts_every_component_extension() {
        for ext in COMPONENT_EXTENSIONS {
            assert!(
                is_paired_story_candidate(&format!("src/Button.{ext}")),
                "{ext}"
            );
        }
    }

    #[test]
    fn is_paired_story_candidate_rejects_a_story_files_own_path() {
        // `Button.stories.tsx`'s stem is `Button.stories`, which contains a
        // `.` — the same "double extension" rule that excludes `X.test.tsx`
        // also keeps a story file from ever being treated as its own
        // pairing candidate.
        assert!(!is_paired_story_candidate("src/Button.stories.tsx"));
    }

    #[test]
    fn is_paired_story_candidate_rejects_double_extensions_and_index() {
        assert!(!is_paired_story_candidate("src/Button.test.tsx"));
        assert!(!is_paired_story_candidate("src/Button/index.tsx"));
    }

    #[test]
    fn is_paired_story_candidate_rejects_an_unrecognized_extension() {
        assert!(!is_paired_story_candidate("src/README.md"));
    }

    #[test]
    fn find_paired_story_file_finds_a_sibling_story() {
        let tree = vec![
            "src/Button.tsx".to_string(),
            "src/Button.stories.tsx".to_string(),
        ];
        assert_eq!(
            find_paired_story_file(&tree, "src/Button.tsx"),
            Some("src/Button.stories.tsx".to_string())
        );
    }

    #[test]
    fn find_paired_story_file_works_at_the_repository_root() {
        let tree = vec!["Button.tsx".to_string(), "Button.stories.tsx".to_string()];
        assert_eq!(
            find_paired_story_file(&tree, "Button.tsx"),
            Some("Button.stories.tsx".to_string())
        );
    }

    #[test]
    fn find_paired_story_file_prefers_tsx_over_other_extensions() {
        let tree = vec![
            "src/Button.tsx".to_string(),
            "src/Button.stories.js".to_string(),
            "src/Button.stories.tsx".to_string(),
            "src/Button.stories.ts".to_string(),
        ];
        assert_eq!(
            find_paired_story_file(&tree, "src/Button.tsx"),
            Some("src/Button.stories.tsx".to_string())
        );
    }

    #[test]
    fn find_paired_story_file_falls_back_down_the_priority_list() {
        let tree = vec![
            "src/Button.tsx".to_string(),
            "src/Button.stories.cjs".to_string(),
        ];
        assert_eq!(
            find_paired_story_file(&tree, "src/Button.tsx"),
            Some("src/Button.stories.cjs".to_string())
        );
    }

    #[test]
    fn find_paired_story_file_ignores_a_same_named_story_in_another_directory() {
        let tree = vec![
            "src/Button.tsx".to_string(),
            "other/Button.stories.tsx".to_string(),
        ];
        assert_eq!(find_paired_story_file(&tree, "src/Button.tsx"), None);
    }

    #[test]
    fn find_paired_story_file_none_when_no_candidate_is_present() {
        let tree = vec!["src/Button.tsx".to_string()];
        assert_eq!(find_paired_story_file(&tree, "src/Button.tsx"), None);
    }

    #[test]
    fn find_paired_story_file_none_for_an_ineligible_component_path() {
        let tree = vec![
            "src/Button/index.tsx".to_string(),
            "src/Button/index.stories.tsx".to_string(),
        ];
        assert_eq!(find_paired_story_file(&tree, "src/Button/index.tsx"), None);
    }

    // -- candidate_component_paths (review fix a1/a3, the reverse of
    // find_paired_story_file) --------------------------------------------

    #[test]
    fn candidate_component_paths_lists_every_component_extension_in_the_same_directory() {
        assert_eq!(
            candidate_component_paths("src/Button.stories.tsx"),
            vec![
                "src/Button.tsx".to_string(),
                "src/Button.ts".to_string(),
                "src/Button.jsx".to_string(),
                "src/Button.js".to_string(),
                "src/Button.vue".to_string(),
                "src/Button.svelte".to_string(),
            ]
        );
    }

    #[test]
    fn candidate_component_paths_works_at_the_repository_root() {
        assert_eq!(
            candidate_component_paths("Button.stories.tsx"),
            vec![
                "Button.tsx".to_string(),
                "Button.ts".to_string(),
                "Button.jsx".to_string(),
                "Button.js".to_string(),
                "Button.vue".to_string(),
                "Button.svelte".to_string(),
            ]
        );
    }

    #[test]
    fn candidate_component_paths_empty_when_the_stem_does_not_end_in_stories() {
        // Doesn't actually end in ".stories" (mid-stem "stories" only,
        // which `is_story_file`'s looser `contains` would still accept) —
        // nothing coherent to strip.
        assert_eq!(
            candidate_component_paths("src/my.stories.thing.tsx"),
            Vec::<String>::new()
        );
    }

    // -- first_present_paired_story -----------------------------------------

    #[test]
    fn first_present_paired_story_matches_find_paired_story_file() {
        let present: HashSet<&str> = ["src/Button.stories.ts"].into_iter().collect();
        assert_eq!(
            first_present_paired_story("src", "Button", &present),
            Some("src/Button.stories.ts".to_string())
        );
        assert_eq!(
            first_present_paired_story("src", "Button", &HashSet::new()),
            None
        );
    }

    // -- find_install ------------------------------------------------------

    #[test]
    fn find_install_finds_a_lockfile_at_the_project_dir() {
        let tree = vec![
            "apps/web/.storybook/main.ts".to_string(),
            "apps/web/package-lock.json".to_string(),
        ];
        assert_eq!(
            find_install(&tree, "apps/web"),
            Some(("apps/web".to_string(), InstallCommand::NpmCi))
        );
    }

    #[test]
    fn find_install_walks_up_to_a_monorepo_root_lockfile() {
        let tree = vec![
            "apps/web/.storybook/main.ts".to_string(),
            "pnpm-lock.yaml".to_string(),
        ];
        assert_eq!(
            find_install(&tree, "apps/web"),
            Some(("".to_string(), InstallCommand::PnpmInstall))
        );
    }

    #[test]
    fn find_install_prefers_npm_over_other_lockfiles_in_the_same_directory() {
        let tree = vec![
            "package-lock.json".to_string(),
            "yarn.lock".to_string(),
            "bun.lock".to_string(),
        ];
        assert_eq!(
            find_install(&tree, ""),
            Some(("".to_string(), InstallCommand::NpmCi))
        );
    }

    #[test]
    fn find_install_none_without_any_lockfile() {
        let tree = vec!["apps/web/.storybook/main.ts".to_string()];
        assert_eq!(find_install(&tree, "apps/web"), None);
    }

    #[test]
    fn find_install_recognizes_yarn_and_bun() {
        assert_eq!(
            find_install(&["yarn.lock".to_string()], ""),
            Some(("".to_string(), InstallCommand::YarnInstall))
        );
        assert_eq!(
            find_install(&["bun.lockb".to_string()], ""),
            Some(("".to_string(), InstallCommand::BunInstall))
        );
    }

    // -- find_storybook_bin --------------------------------------------

    #[test]
    fn find_storybook_bin_finds_it_at_the_project_dir() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let bin_dir = tmp.path().join("apps/web/node_modules/.bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir");
        std::fs::write(bin_dir.join(storybook_bin_name()), "").expect("write");

        assert_eq!(
            find_storybook_bin(tmp.path(), "apps/web"),
            Some(bin_dir.join(storybook_bin_name()))
        );
    }

    #[test]
    fn find_storybook_bin_walks_up_to_a_monorepo_root_node_modules() {
        let tmp = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(tmp.path().join("apps/web")).expect("mkdir");
        let bin_dir = tmp.path().join("node_modules/.bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir");
        std::fs::write(bin_dir.join(storybook_bin_name()), "").expect("write");

        assert_eq!(
            find_storybook_bin(tmp.path(), "apps/web"),
            Some(bin_dir.join(storybook_bin_name()))
        );
    }

    #[test]
    fn find_storybook_bin_none_when_missing_everywhere() {
        let tmp = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir_all(tmp.path().join("apps/web")).expect("mkdir");
        assert_eq!(find_storybook_bin(tmp.path(), "apps/web"), None);
    }

    // -- parse_index_json / pair_stories ---------------------------------

    fn index_json(entries: &[(&str, &str, &str, &str, &str)]) -> IndexJson {
        let mut map = IndexMap::new();
        for (id, title, name, import_path, entry_type) in entries {
            map.insert(
                id.to_string(),
                IndexEntry {
                    id: id.to_string(),
                    title: title.to_string(),
                    name: name.to_string(),
                    import_path: import_path.to_string(),
                    export_name: None,
                    entry_type: entry_type.to_string(),
                },
            );
        }
        IndexJson { v: 5, entries: map }
    }

    #[test]
    fn parse_index_json_parses_a_real_shaped_document() {
        let bytes = br#"{
            "v": 5,
            "entries": {
                "button--primary": {
                    "id": "button--primary",
                    "title": "Button",
                    "name": "Primary",
                    "importPath": "./src/Button.stories.tsx",
                    "exportName": "Primary",
                    "type": "story"
                }
            }
        }"#;
        let index = parse_index_json(bytes).expect("parse");
        assert_eq!(index.v, 5);
        let entry = &index.entries["button--primary"];
        assert_eq!(entry.title, "Button");
        assert_eq!(entry.import_path, "./src/Button.stories.tsx");
        assert_eq!(entry.export_name.as_deref(), Some("Primary"));
        assert_eq!(entry.entry_type, "story");
    }

    #[test]
    fn pair_stories_pairs_entries_present_on_both_sides() {
        let base = index_json(&[("a--primary", "A", "Primary", "./src/A.stories.tsx", "story")]);
        let head = index_json(&[("a--primary", "A", "Primary", "./src/A.stories.tsx", "story")]);
        let result = pair_stories(
            Some((&base, "./src/A.stories.tsx")),
            Some((&head, "./src/A.stories.tsx")),
        );
        assert_eq!(
            result.stories,
            vec![StoryPair {
                id: "a--primary".to_string(),
                title: "A".to_string(),
                name: "Primary".to_string(),
                base: true,
                head: true,
            }]
        );
        assert!(!result.missing_in_index_base);
        assert!(!result.missing_in_index_head);
    }

    #[test]
    fn pair_stories_reports_a_head_only_story_as_added() {
        let head = index_json(&[("a--new", "A", "New", "./src/A.stories.tsx", "story")]);
        let result = pair_stories(None, Some((&head, "./src/A.stories.tsx")));
        assert_eq!(
            result.stories,
            vec![StoryPair {
                id: "a--new".to_string(),
                title: "A".to_string(),
                name: "New".to_string(),
                base: false,
                head: true,
            }]
        );
    }

    #[test]
    fn pair_stories_reports_a_base_only_story_as_removed() {
        let base = index_json(&[("a--old", "A", "Old", "./src/A.stories.tsx", "story")]);
        let result = pair_stories(Some((&base, "./src/A.stories.tsx")), None);
        assert_eq!(
            result.stories,
            vec![StoryPair {
                id: "a--old".to_string(),
                title: "A".to_string(),
                name: "Old".to_string(),
                base: true,
                head: false,
            }]
        );
    }

    #[test]
    fn pair_stories_ignores_docs_entries() {
        let head = index_json(&[
            ("a--primary", "A", "Primary", "./src/A.stories.tsx", "story"),
            ("a--docs", "A", "Docs", "./src/A.stories.tsx", "docs"),
        ]);
        let result = pair_stories(None, Some((&head, "./src/A.stories.tsx")));
        assert_eq!(result.stories.len(), 1);
        assert_eq!(result.stories[0].id, "a--primary");
    }

    /// Review "b6" (regression for "m6"): with several entries for the SAME
    /// story file (several named exports — `Primary`/`Secondary`/… — all
    /// sharing one `importPath`), the pairing order must be exactly
    /// `index.json`'s own declared order, deliberately chosen here to NOT
    /// be alphabetical (a `HashMap`'s randomized iteration order could
    /// still accidentally match an alphabetically-sorted input on some
    /// runs — this input can't accidentally look ordered either way).
    #[test]
    fn pair_stories_preserves_index_json_order_across_several_stories_in_one_file() {
        let head = index_json(&[
            ("z--zulu", "Z", "Zulu", "./src/Z.stories.tsx", "story"),
            ("z--alpha", "Z", "Alpha", "./src/Z.stories.tsx", "story"),
            ("z--mike", "Z", "Mike", "./src/Z.stories.tsx", "story"),
            ("z--bravo", "Z", "Bravo", "./src/Z.stories.tsx", "story"),
            ("z--yankee", "Z", "Yankee", "./src/Z.stories.tsx", "story"),
        ]);
        let result = pair_stories(None, Some((&head, "./src/Z.stories.tsx")));
        let ids: Vec<&str> = result.stories.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["z--zulu", "z--alpha", "z--mike", "z--bravo", "z--yankee"],
            "pair_stories must preserve index.json's own declared entry order, \
             not re-sort or shuffle it"
        );
    }

    /// Same regression as `pair_stories_preserves_index_json_order_across_several_stories_in_one_file`,
    /// one level down: `IndexJson`'s `entries` map itself must come back out
    /// of real JSON bytes in the exact order the JSON object declared them,
    /// for [`story_entries`]'s (and so [`pair_stories`]'s) ordering to have
    /// anything correct to build on in the first place.
    #[test]
    fn parse_index_json_preserves_declared_entry_order_with_several_entries() {
        let bytes = br#"{
            "v": 5,
            "entries": {
                "z--zulu": {"id": "z--zulu", "title": "Z", "name": "Zulu", "importPath": "./src/Z.stories.tsx", "type": "story"},
                "z--alpha": {"id": "z--alpha", "title": "Z", "name": "Alpha", "importPath": "./src/Z.stories.tsx", "type": "story"},
                "z--mike": {"id": "z--mike", "title": "Z", "name": "Mike", "importPath": "./src/Z.stories.tsx", "type": "story"},
                "z--bravo": {"id": "z--bravo", "title": "Z", "name": "Bravo", "importPath": "./src/Z.stories.tsx", "type": "story"}
            }
        }"#;
        let index = parse_index_json(bytes).expect("parse");
        let ids: Vec<&str> = index.entries.keys().map(|k| k.as_str()).collect();
        assert_eq!(ids, vec!["z--zulu", "z--alpha", "z--mike", "z--bravo"]);
    }

    #[test]
    fn pair_stories_flags_missing_in_index_when_ready_but_no_entry_matches() {
        let base = index_json(&[]);
        let result = pair_stories(Some((&base, "./src/A.stories.tsx")), None);
        assert!(result.stories.is_empty());
        assert!(result.missing_in_index_base);
        assert!(!result.missing_in_index_head);
    }

    #[test]
    fn pair_stories_does_not_flag_missing_in_index_for_a_side_not_ready() {
        let result = pair_stories(None, None);
        assert!(!result.missing_in_index_base);
        assert!(!result.missing_in_index_head);
    }

    // -- import_path ------------------------------------------------------

    #[test]
    fn import_path_prefixes_with_dot_slash_at_the_repo_root() {
        assert_eq!(
            import_path("", "src/Button.stories.tsx"),
            Some("./src/Button.stories.tsx".to_string())
        );
    }

    #[test]
    fn import_path_strips_the_project_dir_prefix_in_a_monorepo() {
        assert_eq!(
            import_path("apps/web", "apps/web/src/Button.stories.tsx"),
            Some("./src/Button.stories.tsx".to_string())
        );
    }

    #[test]
    fn import_path_none_when_the_story_path_is_not_under_the_project_dir() {
        assert_eq!(
            import_path("apps/web", "apps/other/src/Button.stories.tsx"),
            None
        );
    }

    // -- cache_out_dir / project_hash -------------------------------------

    #[test]
    fn cache_out_dir_is_stable_and_keyed_by_repo_sha_and_project() {
        let root = Path::new("/data/storybook");
        let sha: Sha = "a".repeat(40).parse().expect("sha");
        let path = cache_out_dir(root, RepoId(1), &sha, "apps/web");
        assert_eq!(path, cache_out_dir(root, RepoId(1), &sha, "apps/web"));
        assert_ne!(path, cache_out_dir(root, RepoId(1), &sha, ""));
        assert_ne!(path, cache_out_dir(root, RepoId(2), &sha, "apps/web"));
        assert!(path.ends_with("out"));
        assert!(path.starts_with(root.join("1").join("a".repeat(40))));
    }

    // -- run_build_with (docs/design.md §1: no real npm/storybook call) --

    /// A fake `install` step: instead of running a real package manager, it
    /// writes a real (but tiny, `cfg(unix)`) `storybook` script at
    /// `node_modules/.bin/storybook` under `cwd` — mimicking what a real
    /// `npm ci` would leave behind — so `find_storybook_bin` finds it on
    /// disk for real, and the ACTUAL build step spawns it for real,
    /// exercising [`run_subprocess`]'s own spawn/timeout/capture logic
    /// without ever touching the network.
    fn no_cancel() -> Arc<AtomicBool> {
        Arc::new(AtomicBool::new(false))
    }

    #[cfg(unix)]
    fn fake_install_leaves_a_fake_storybook_binary(
        cwd: &Path,
        _command: InstallCommand,
        _cancelled: &AtomicBool,
        _timeout: Duration,
    ) -> RunOutcome {
        let bin_dir = cwd.join("node_modules/.bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir bin dir");
        let script = "#!/bin/sh\nmkdir -p \"$3\"\nprintf '{\"v\":5,\"entries\":{}}' > \"$3/index.json\"\nexit 0\n";
        let script_path = bin_dir.join("storybook");
        std::fs::write(&script_path, script).expect("write fake storybook");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod");
        RunOutcome {
            ok: true,
            output_tail: String::new(),
        }
    }

    #[cfg(unix)]
    fn fake_install_that_fails(
        _cwd: &Path,
        _command: InstallCommand,
        _cancelled: &AtomicBool,
        _timeout: Duration,
    ) -> RunOutcome {
        RunOutcome {
            ok: false,
            output_tail: "npm ERR! network failure".to_string(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn run_build_with_succeeds_end_to_end_against_a_real_fake_storybook_binary() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
        write_file(dir.path(), "package-lock.json", "{}\n");
        write_file(dir.path(), "src/Button.stories.tsx", "export default {}\n");
        commit_all(dir.path(), "add story");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let work = tempfile::tempdir().expect("tempdir");
        let out_dir = work.path().join("out");
        let tmp_root = work.path().join("tmp");
        let req = BuildRequest {
            repo_path: dir.path().to_path_buf(),
            sha,
            project_dir: String::new(),
            out_dir: out_dir.clone(),
            tmp_root: tmp_root.clone(),
            cancelled: no_cancel(),
        };

        let outcome =
            run_build_with(&req, fake_install_leaves_a_fake_storybook_binary).expect("run_build");
        assert!(outcome.ok, "log_tail: {}", outcome.log_tail);
        assert!(out_dir.join("index.json").is_file());
        // The temporary worktree must not survive a successful build.
        assert!(
            std::fs::read_dir(&tmp_root)
                .expect("read tmp dir")
                .next()
                .is_none()
        );
    }

    #[cfg(unix)]
    #[test]
    fn run_build_with_reports_install_failure_without_reaching_the_build_step() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
        write_file(dir.path(), "package-lock.json", "{}\n");
        write_file(dir.path(), "src/Button.stories.tsx", "export default {}\n");
        commit_all(dir.path(), "add story");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let work = tempfile::tempdir().expect("tempdir");
        let req = BuildRequest {
            repo_path: dir.path().to_path_buf(),
            sha,
            project_dir: String::new(),
            out_dir: work.path().join("out"),
            tmp_root: work.path().join("tmp"),
            cancelled: no_cancel(),
        };

        let outcome = run_build_with(&req, fake_install_that_fails).expect("run_build");
        assert!(!outcome.ok);
        assert!(outcome.log_tail.contains("network failure"));
    }

    /// Like [`fake_install_leaves_a_fake_storybook_binary`], but the fake
    /// `storybook` script exits 1 instead of writing `index.json` — for
    /// [`run_build_with_cleans_up_the_staging_directory_on_a_failed_build`]
    /// (review "m2").
    #[cfg(unix)]
    fn fake_install_leaves_a_failing_fake_storybook_binary(
        cwd: &Path,
        _command: InstallCommand,
        _cancelled: &AtomicBool,
        _timeout: Duration,
    ) -> RunOutcome {
        let bin_dir = cwd.join("node_modules/.bin");
        std::fs::create_dir_all(&bin_dir).expect("mkdir bin dir");
        let script_path = bin_dir.join("storybook");
        std::fs::write(&script_path, "#!/bin/sh\nexit 1\n").expect("write fake storybook");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod");
        RunOutcome {
            ok: true,
            output_tail: String::new(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn run_build_with_cleans_up_the_staging_directory_on_a_failed_build() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
        write_file(dir.path(), "package-lock.json", "{}\n");
        write_file(dir.path(), "src/Button.stories.tsx", "export default {}\n");
        commit_all(dir.path(), "add story");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let work = tempfile::tempdir().expect("tempdir");
        let out_dir = work.path().join("out");
        let req = BuildRequest {
            repo_path: dir.path().to_path_buf(),
            sha,
            project_dir: String::new(),
            out_dir: out_dir.clone(),
            tmp_root: work.path().join("tmp"),
            cancelled: no_cancel(),
        };

        let outcome = run_build_with(&req, fake_install_leaves_a_failing_fake_storybook_binary)
            .expect("run_build");
        assert!(!outcome.ok);
        // Review "m2": a failed build must never leave `out_dir` (a stray,
        // incomplete cache directory a later `GET` could otherwise
        // mistake for a real one) or its own staging directory behind.
        assert!(!out_dir.exists());
        let leftovers: Vec<String> = std::fs::read_dir(work.path())
            .expect("read work dir")
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".partial-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "found leftover staging dirs: {leftovers:?}"
        );
    }

    // -- run_subprocess (review "m3"/"m5"/"m8") --------------------------

    #[cfg(unix)]
    fn write_executable_script(path: &Path, contents: &str) {
        std::fs::write(path, contents).expect("write script");
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }

    #[cfg(unix)]
    #[test]
    fn run_subprocess_does_not_hang_when_a_grandchild_holds_the_output_pipe_open() {
        // The main script exits almost immediately, but leaves a
        // grandchild running for 5s — inheriting the SAME process group
        // (no `setsid`/job control in a non-interactive script), so
        // `guard.kill()` (called unconditionally now, not just on timeout —
        // review "m3") reaches it too, closing the pipe promptly instead of
        // this call blocking for the grandchild's own full lifetime.
        let tmp = tempfile::tempdir().expect("tempdir");
        let script = tmp.path().join("spawn_grandchild.sh");
        write_executable_script(&script, "#!/bin/sh\nsleep 5 &\nexit 0\n");

        let start = Instant::now();
        let outcome = run_subprocess(
            tmp.path(),
            script.to_str().expect("utf8 path"),
            &[],
            &[],
            &AtomicBool::new(false),
            Duration::from_secs(10),
        );
        let elapsed = start.elapsed();
        assert!(outcome.ok, "log_tail: {}", outcome.output_tail);
        assert!(
            elapsed < Duration::from_secs(3),
            "took {elapsed:?} — a grandchild holding the output pipe open blocked this call"
        );
    }

    #[cfg(unix)]
    #[test]
    fn run_subprocess_stops_promptly_once_cancelled_mid_wait() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let script = tmp.path().join("sleep.sh");
        write_executable_script(&script, "#!/bin/sh\nsleep 5\n");

        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_for_thread = Arc::clone(&cancelled);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            cancelled_for_thread.store(true, Ordering::Relaxed);
        });

        let start = Instant::now();
        let outcome = run_subprocess(
            tmp.path(),
            script.to_str().expect("utf8 path"),
            &[],
            &[],
            &cancelled,
            Duration::from_secs(10),
        );
        let elapsed = start.elapsed();
        assert!(!outcome.ok);
        assert!(
            outcome.output_tail.contains("cancelled"),
            "{}",
            outcome.output_tail
        );
        assert!(elapsed < Duration::from_secs(2), "took {elapsed:?}");
    }

    #[cfg(unix)]
    #[test]
    fn run_subprocess_is_cancelled_before_ever_spawning_when_already_flagged() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let marker = tmp.path().join("spawned.marker");
        let script = tmp.path().join("touch_marker.sh");
        write_executable_script(
            &script,
            &format!("#!/bin/sh\ntouch '{}'\n", marker.display()),
        );

        let outcome = run_subprocess(
            tmp.path(),
            script.to_str().expect("utf8 path"),
            &[],
            &[],
            &AtomicBool::new(true),
            Duration::from_secs(10),
        );
        assert!(!outcome.ok);
        assert!(!marker.exists(), "must not spawn once already cancelled");
    }

    #[cfg(unix)]
    #[test]
    fn run_subprocess_captures_several_megabytes_of_output_without_deadlocking() {
        // Bigger than any OS pipe buffer (64KB on Linux, 16KB on macOS) —
        // a naive "wait for exit, then read the pipe" implementation would
        // deadlock (the child blocks writing once the buffer fills, and
        // never reaches its own exit).
        let tmp = tempfile::tempdir().expect("tempdir");
        let script = tmp.path().join("big_output.sh");
        write_executable_script(&script, "#!/bin/sh\nyes | head -c 4000000\n");

        let outcome = run_subprocess(
            tmp.path(),
            script.to_str().expect("utf8 path"),
            &[],
            &[],
            &AtomicBool::new(false),
            Duration::from_secs(10),
        );
        assert!(outcome.ok, "log_tail: {}", outcome.output_tail);
    }

    #[cfg(unix)]
    #[test]
    fn run_subprocess_times_out_and_kills_a_sleeping_process() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let script = tmp.path().join("sleep.sh");
        write_executable_script(&script, "#!/bin/sh\nsleep 30\n");

        let outcome = run_subprocess(
            tmp.path(),
            script.to_str().expect("utf8 path"),
            &[],
            &[],
            &AtomicBool::new(false),
            Duration::from_millis(200),
        );
        assert!(!outcome.ok);
        assert!(
            outcome.output_tail.contains("did not finish within"),
            "{}",
            outcome.output_tail
        );
    }

    #[test]
    fn run_build_reports_no_lockfile_without_spawning_anything() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
        write_file(dir.path(), "src/Button.stories.tsx", "export default {}\n");
        commit_all(dir.path(), "add story, no lockfile");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let work = tempfile::tempdir().expect("tempdir");
        let req = BuildRequest {
            repo_path: dir.path().to_path_buf(),
            sha,
            project_dir: String::new(),
            out_dir: work.path().join("out"),
            tmp_root: work.path().join("tmp"),
            cancelled: no_cancel(),
        };

        let outcome = run_build(&req).expect("run_build");
        assert!(!outcome.ok);
        assert_eq!(outcome.log_tail, "no lockfile");
    }

    #[test]
    fn run_build_is_cancelled_before_ever_creating_a_worktree() {
        // Review "a1": a build must bail out before touching git at all
        // (opening the repo, checking out every file at `sha` into a fresh
        // worktree) once already cancelled — not just once some subprocess
        // is already running.
        let (dir, repo) = init_repo();
        write_file(dir.path(), ".storybook/main.ts", "export default {}\n");
        write_file(dir.path(), "package-lock.json", "{}\n");
        write_file(dir.path(), "src/Button.stories.tsx", "export default {}\n");
        commit_all(dir.path(), "add story");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let work = tempfile::tempdir().expect("tempdir");
        let tmp_root = work.path().join("tmp");
        let req = BuildRequest {
            repo_path: dir.path().to_path_buf(),
            sha,
            project_dir: String::new(),
            out_dir: work.path().join("out"),
            tmp_root: tmp_root.clone(),
            cancelled: Arc::new(AtomicBool::new(true)),
        };

        let outcome = run_build(&req).expect("run_build");
        assert!(!outcome.ok);
        assert!(
            outcome.log_tail.contains("cancelled"),
            "{}",
            outcome.log_tail
        );
        // Nothing under `tmp_root` at all — it was never even created, let
        // alone a worktree checked out into it.
        assert!(!tmp_root.exists());
    }

    // -- cleanup_repo_cache / wipe_tmp_root -------------------------------

    #[test]
    fn cleanup_repo_cache_removes_only_unreferenced_commit_directories() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha1 = repo.rev_parse("HEAD").expect("rev-parse");
        write_file(dir.path(), "a.txt", "v2\n");
        commit_all(dir.path(), "v2");
        let sha2 = repo.rev_parse("HEAD").expect("rev-parse");

        let storybook_root = tempfile::tempdir().expect("tempdir");
        let repo_dir = storybook_root.path().join("1");
        std::fs::create_dir_all(repo_dir.join(sha1.as_ref())).expect("mkdir sha1");
        std::fs::create_dir_all(repo_dir.join(sha2.as_ref())).expect("mkdir sha2");

        let mut referenced = HashSet::new();
        referenced.insert(sha2.clone());
        cleanup_repo_cache(storybook_root.path(), RepoId(1), &referenced);

        assert!(!repo_dir.join(sha1.as_ref()).exists());
        assert!(repo_dir.join(sha2.as_ref()).exists());
    }

    #[test]
    fn cleanup_repo_cache_is_a_no_op_when_nothing_was_ever_cached() {
        let storybook_root = tempfile::tempdir().expect("tempdir");
        // Must not panic/error just because `<root>/<repo_id>/` doesn't
        // exist yet (a repo that never had a Storybook build attempted).
        cleanup_repo_cache(storybook_root.path(), RepoId(1), &HashSet::new());
    }

    #[test]
    fn wipe_tmp_root_removes_the_tmp_directory_and_tolerates_it_being_absent() {
        let storybook_root = tempfile::tempdir().expect("tempdir");
        let tmp = tmp_worktree_root(storybook_root.path());
        std::fs::create_dir_all(tmp.join("leftover")).expect("mkdir");

        wipe_tmp_root(storybook_root.path());
        assert!(!tmp.exists());

        // Calling it again (nothing left) must not panic.
        wipe_tmp_root(storybook_root.path());
    }

    #[test]
    fn wipe_stale_staging_dirs_removes_partial_output_but_keeps_real_output() {
        let storybook_root = tempfile::tempdir().expect("tempdir");
        let project_dir = storybook_root
            .path()
            .join("1")
            .join("a".repeat(40))
            .join("deadbeefcafefeed");
        let real_out = project_dir.join("out");
        let stale_staging = project_dir.join("out.partial-abc123");
        std::fs::create_dir_all(real_out.join("assets")).expect("mkdir real out");
        std::fs::write(real_out.join("index.json"), "{}").expect("write index.json");
        std::fs::create_dir_all(&stale_staging).expect("mkdir stale staging");
        std::fs::write(stale_staging.join("index.json"), "{}").expect("write partial index.json");

        // A leftover in `tmp` must be left for `wipe_tmp_root` alone, not
        // touched by this function.
        let tmp_leftover = tmp_worktree_root(storybook_root.path()).join("out.partial-should-stay");
        std::fs::create_dir_all(&tmp_leftover).expect("mkdir tmp leftover");

        wipe_stale_staging_dirs(storybook_root.path());

        assert!(real_out.join("index.json").is_file());
        assert!(!stale_staging.exists());
        assert!(tmp_leftover.exists());
    }

    #[test]
    fn wipe_stale_staging_dirs_tolerates_a_missing_storybook_root() {
        let missing = tempfile::tempdir().expect("tempdir").path().join("gone");
        wipe_stale_staging_dirs(&missing);
    }

    // -- cleanup_orphaned_worktree_registrations (review "m7") -----------

    #[test]
    fn cleanup_orphaned_worktree_registrations_only_touches_worktrees_under_tmp_root() {
        let (dir, repo) = init_repo();
        write_file(dir.path(), "a.txt", "v1\n");
        commit_all(dir.path(), "v1");
        let sha = repo.rev_parse("HEAD").expect("rev-parse");

        let storybook_root = tempfile::tempdir().expect("tempdir");
        // Canonicalized the same way `cleanup_orphaned_worktree_registrations`
        // itself does (via `canonicalize_for_worktree_compare`, not a raw
        // `std::fs::canonicalize`, which on Windows adds a `\\?\` prefix git
        // does not record), so the path `worktree_add_detached` records is
        // the one the function under test compares against.
        let canonical_storybook_root = canonicalize_for_worktree_compare(storybook_root.path());
        let tmp_root = tmp_worktree_root(&canonical_storybook_root);
        std::fs::create_dir_all(&tmp_root).expect("mkdir tmp_root");
        let under_tmp = tmp_root.join("abc123");
        repo.worktree_add_detached(&under_tmp, &sha)
            .expect("add under tmp");

        let external = tempfile::tempdir().expect("tempdir");
        let external_worktree = external.path().join("my-checkout");
        repo.worktree_add_detached(&external_worktree, &sha)
            .expect("add external");

        // Simulate both being physically gone (a killed build for the one
        // under `tmp_root`; an unmounted external disk for the other) —
        // this must run AFTER `wipe_tmp_root` in real use, but the
        // function itself doesn't depend on the directory's presence
        // either way.
        std::fs::remove_dir_all(&under_tmp).expect("remove under tmp");
        std::fs::remove_dir_all(&external_worktree).expect("remove external");

        cleanup_orphaned_worktree_registrations(dir.path(), storybook_root.path());

        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(dir.path())
            .args(["worktree", "list"])
            .output()
            .expect("run git worktree list");
        let listing = String::from_utf8_lossy(&output.stdout);
        assert!(!listing.contains("abc123"));
        // The §1 hazard a blanket `git worktree prune` would not have
        // avoided: an external worktree that's merely unreachable right
        // now must keep its own registration.
        assert!(listing.contains("my-checkout"));
    }

    // -- canonicalize_for_worktree_compare on Windows ---------------------

    #[cfg(windows)]
    #[test]
    fn canonicalize_for_worktree_compare_has_no_verbatim_prefix_and_keeps_a_missing_child() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = canonicalize_for_worktree_compare(tmp.path());
        assert!(!dir.to_string_lossy().starts_with(r"\\?\"), "{dir:?}");
        // A directory that does not exist yet is resolved through its parent.
        let child = canonicalize_for_worktree_compare(&tmp.path().join("not").join("yet"));
        assert_eq!(child, dir.join("not").join("yet"));
        // A short (8.3) spelling gives the long name git records. `%TEMP%` has one on
        // the runners (`RUNNER~1`); where the path has no short form this is a no-op.
        let short = std::env::temp_dir();
        let long = canonicalize_for_worktree_compare(&short);
        assert!(!long.to_string_lossy().contains('~') || !short.exists());
        assert!(!long.to_string_lossy().starts_with(r"\\?\"), "{long:?}");
    }
}
