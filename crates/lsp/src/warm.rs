//! Picking the files that make tsc load every TypeScript project of a
//! worktree ([`crate::LspConfig::warm_typescript_projects`], docs/design.md
//! §12 "TypeScript のプロジェクトを温める", Issues #55 and #327).
//!
//! tsc 7 answers `callHierarchy/incomingCalls` only from projects it has
//! already loaded, and it loads a project when a file of it is first asked
//! about. The pieces here are pure (no process is started):
//!
//! - [`scan`] walks the worktree once and finds the config directories and
//!   the TypeScript / JavaScript sources.
//! - [`parse_show_config`] reads the output of `tsc -p <config> --showConfig`.
//! - [`Planner`] decides, from those `--showConfig` results, one file per
//!   config. It never runs anything: [`Planner::step`] answers either
//!   [`Step::Need`] (these configs still need a `--showConfig` result) or
//!   [`Step::Done`] (the files to warm, in order). The caller runs the
//!   `--showConfig`s and calls `step` again.
//!
//! The process side lives in `server.rs` (`warm_projects`): it runs the
//! `--showConfig`s with the language server's own executable, at most
//! [`MAX_PARALLEL`] at once, and feeds the results back to the planner. The
//! former selection (no `--showConfig`) is what the planner does for a
//! directory whose `--showConfig` fails.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};

/// At most this many projects (configs) are warmed. Directories are taken in
/// path order and a directory's whole group of configs is added at once, so a
/// group that would cross the limit is cut together with everything after it.
pub(crate) const MAX_PROJECTS: usize = 64;

/// The walk gives up after visiting this many directory entries, so a huge
/// worktree can't make the scan itself slow. Whatever was found is used.
const MAX_ENTRIES: usize = 200_000;

/// What [`scan`] found under a worktree.
#[derive(Debug, Default)]
pub(crate) struct Scan {
    /// Config directory -> the config tsc starts from there (`tsconfig.json`,
    /// else `jsconfig.json`).
    configs: BTreeMap<PathBuf, PathBuf>,
    /// TypeScript sources (declaration files excluded), sorted.
    ts: Vec<PathBuf>,
    /// JavaScript sources, sorted.
    js: Vec<PathBuf>,
}

/// Walks `root`. `node_modules` and directories starting with `.` are never
/// entered, and symbolic links are not followed. Blocking: run it on a
/// blocking thread.
pub(crate) fn scan(root: &Path) -> Scan {
    // (has tsconfig.json, has jsconfig.json) per directory.
    let mut found: BTreeMap<PathBuf, (bool, bool)> = BTreeMap::new();
    let mut ts: Vec<PathBuf> = Vec::new();
    let mut js: Vec<PathBuf> = Vec::new();
    let mut seen = 0usize;
    let mut stack = vec![root.to_path_buf()];
    'walk: while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_ENTRIES {
                break 'walk;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if file_type.is_dir() {
                if name_str != "node_modules" && !name_str.starts_with('.') {
                    stack.push(entry.path());
                }
            } else if file_type.is_file() {
                if name_str == "tsconfig.json" {
                    found.entry(dir.clone()).or_default().0 = true;
                } else if name_str == "jsconfig.json" {
                    found.entry(dir.clone()).or_default().1 = true;
                } else if is_source(&name_str) {
                    ts.push(entry.path());
                } else if is_js_source(&name_str) {
                    js.push(entry.path());
                }
            }
        }
    }
    ts.sort();
    js.sort();
    let configs = found
        .into_iter()
        .map(|(dir, (has_ts, _))| {
            let config = dir.join(if has_ts {
                "tsconfig.json"
            } else {
                "jsconfig.json"
            });
            (dir, config)
        })
        .collect();
    Scan { configs, ts, js }
}

/// The part of `tsc -p <config> --showConfig` that the selection uses.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ShowConfig {
    /// The expanded root files, as absolute lexically normalized paths.
    pub(crate) files: Vec<PathBuf>,
    /// The referenced configs, as absolute lexically normalized paths
    /// (a directory reference is already `<dir>/tsconfig.json`).
    pub(crate) references: Vec<PathBuf>,
}

/// Reads the stdout of `tsc -p <config> --showConfig`. `files` (absent means
/// none) and `references[].path` are resolved against the config's directory
/// without touching the disk. A reference ending in `.json` is that file,
/// anything else is the `tsconfig.json` below it (tsc's
/// `resolveProjectReferencePath`). `None` when the output is not JSON or has
/// an unexpected shape.
pub(crate) fn parse_show_config(config: &Path, stdout: &[u8]) -> Option<ShowConfig> {
    let value: serde_json::Value = serde_json::from_slice(stdout).ok()?;
    let object = value.as_object()?;
    let base = config.parent().unwrap_or(Path::new(""));
    let mut files = Vec::new();
    match object.get("files") {
        None | Some(serde_json::Value::Null) => {}
        Some(serde_json::Value::Array(list)) => {
            for item in list {
                files.push(normalize(&base.join(item.as_str()?)));
            }
        }
        Some(_) => return None,
    }
    let mut references = Vec::new();
    match object.get("references") {
        None | Some(serde_json::Value::Null) => {}
        Some(serde_json::Value::Array(list)) => {
            for item in list {
                let path = item.as_object()?.get("path")?.as_str()?;
                let mut resolved = normalize(&base.join(path));
                if !path.ends_with(".json") {
                    resolved.push("tsconfig.json");
                }
                references.push(resolved);
            }
        }
        Some(_) => return None,
    }
    Some(ShowConfig { files, references })
}

/// Removes `.` and resolves `..` against the preceding component.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() && !out.has_root() {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// How many `--showConfig` the caller may run at once; [`Planner::step`]
/// looks ahead to fill this many in one [`Step::Need`].
pub(crate) const MAX_PARALLEL: usize = 8;

/// What [`Planner::step`] wants next.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Step {
    /// These configs have no `--showConfig` result yet. Run them (at most
    /// [`MAX_PARALLEL`] at once), put EVERY outcome into the results map
    /// keyed by the very `PathBuf` returned here (`None` for a failure or a
    /// timeout) and call `step` again. A config is never asked for twice.
    /// One level of the current directory's group can alone exceed
    /// [`MAX_PARALLEL`], so the caller bounds the concurrency itself.
    /// Beyond what the current directory needs, it holds a look-ahead for
    /// the following directories, whose results are simply dropped when the
    /// selection is cut before them.
    Need(Vec<PathBuf>),
    /// The files to warm, in order.
    Done(Vec<PathBuf>),
}

/// Results of `--showConfig` by config path; `None` is a failure.
pub(crate) type Results = HashMap<PathBuf, Option<ShowConfig>>;

/// Picks one file per config from `--showConfig` results
/// (docs/design.md §12 "TypeScript のプロジェクトを温める"). Pure and light
/// (no I/O; calling it on an async thread is fine): it only asks for results
/// through [`Step::Need`].
///
/// Directories are handled one at a time in path order ("path order" is
/// `PathBuf` comparison, per component, as the former selection). For a
/// directory D, its group is the origin config plus the configs reached
/// through `references` (breadth first). Only the files whose nearest config
/// directory is D are candidates in D's group: the default project of such a
/// file is, by definition, the first config of D's group that lists it, so
/// no other directory's group is ever needed to decide. A config that
/// appears in several groups is selected (and counted) in the first group
/// where it gets a file. Per config the pick is the first candidate by path.
/// The configs of a directory are added together, and a directory whose
/// addition would pass [`MAX_PROJECTS`] ends the selection.
pub(crate) struct Planner {
    root: PathBuf,
    scan: Scan,
    /// Directories in path order.
    dirs: Vec<PathBuf>,
    next: usize,
    /// Configs already counted against [`MAX_PROJECTS`].
    counted: HashSet<PathBuf>,
    picked: Vec<PathBuf>,
    finished: bool,
}

impl Planner {
    /// `root` is the worktree root (already canonical; it is only normalized
    /// lexically here).
    pub(crate) fn new(root: &Path, scan: Scan) -> Self {
        let dirs = scan.configs.keys().cloned().collect();
        Self {
            root: normalize(root),
            scan,
            dirs,
            next: 0,
            counted: HashSet::new(),
            picked: Vec::new(),
            finished: false,
        }
    }

    /// Advances as far as `results` allows. Nothing after the cut-off
    /// directory is decided, and its configs are asked for only through the
    /// look-ahead of [`Step::Need`].
    pub(crate) fn step(&mut self, results: &Results) -> Step {
        while !self.finished && self.next < self.dirs.len() {
            let dir = self.dirs[self.next].clone();
            let group = match self.group(&dir, results) {
                Ok(group) => group,
                Err(mut need) => {
                    self.look_ahead(&mut need, results);
                    return Step::Need(need);
                }
            };
            let origin = &self.scan.configs[&dir];
            let selections = if matches!(results.get(origin), Some(None)) {
                // `--showConfig` failed: the former selection for this
                // directory.
                self.legacy_pick(&dir)
                    .map(|file| (origin.clone(), file))
                    .into_iter()
                    .collect()
            } else {
                self.select_group(&dir, &group, results)
            };
            let fresh: Vec<_> = selections
                .into_iter()
                .filter(|(config, _)| !self.counted.contains(config))
                .collect();
            if self.counted.len() + fresh.len() > MAX_PROJECTS {
                self.finished = true;
                break;
            }
            for (config, file) in fresh {
                self.counted.insert(config);
                self.picked.push(file);
            }
            self.next += 1;
        }
        Step::Done(self.picked.clone())
    }

    /// Fills `need` up to [`MAX_PARALLEL`] with what the next directories
    /// will ask for first.
    fn look_ahead(&self, need: &mut Vec<PathBuf>, results: &Results) {
        for dir in &self.dirs[self.next + 1..] {
            if need.len() >= MAX_PARALLEL {
                break;
            }
            if let Err(more) = self.group(dir, results) {
                for config in more {
                    if need.len() < MAX_PARALLEL && !need.contains(&config) {
                        need.push(config);
                    }
                }
            }
        }
    }

    /// Whether a referenced config may be followed.
    fn followable(&self, config: &Path) -> bool {
        config
            .strip_prefix(&self.root)
            .is_ok_and(|rel| !in_node_modules(rel))
    }

    /// The directory's configs: its origin, then `references` breadth first
    /// (each config once). `Err` lists the configs without a result that the
    /// walk reached.
    fn group(&self, dir: &Path, results: &Results) -> Result<Vec<PathBuf>, Vec<PathBuf>> {
        let origin = self.scan.configs[dir].clone();
        let mut seen: HashSet<PathBuf> = HashSet::from([origin.clone()]);
        let mut queue = VecDeque::from([origin]);
        let mut order = Vec::new();
        let mut need = Vec::new();
        while let Some(config) = queue.pop_front() {
            match results.get(&config) {
                None => need.push(config),
                Some(None) => order.push(config),
                Some(Some(show)) => {
                    for reference in &show.references {
                        if self.followable(reference) && seen.insert(reference.clone()) {
                            queue.push_back(reference.clone());
                        }
                    }
                    order.push(config);
                }
            }
        }
        if need.is_empty() {
            Ok(order)
        } else {
            Err(need)
        }
    }

    /// The nearest directory above `file` that holds a config.
    fn nearest_config_dir(&self, file: &Path) -> Option<&PathBuf> {
        file.ancestors()
            .skip(1)
            .find_map(|dir| self.scan.configs.get_key_value(dir).map(|(dir, _)| dir))
    }

    /// One file per config of `dir`'s (complete) group.
    fn select_group(
        &self,
        dir: &Path,
        group: &[PathBuf],
        results: &Results,
    ) -> Vec<(PathBuf, PathBuf)> {
        // The default project of each candidate file: the first config of the
        // group listing it.
        let mut owner: HashMap<&Path, &Path> = HashMap::new();
        for config in group {
            let Some(Some(show)) = results.get(config) else {
                continue;
            };
            for file in &show.files {
                if self.eligible(file)
                    && self.nearest_config_dir(file).map(|d| d.as_path()) == Some(dir)
                {
                    owner.entry(file).or_insert(config);
                }
            }
        }
        let mut selections = Vec::new();
        for config in group {
            let Some(Some(show)) = results.get(config) else {
                continue;
            };
            // JavaScript only for a config with no TypeScript source at all.
            let has_ts = show.files.iter().any(|f| is_ts_file(f));
            let first = show
                .files
                .iter()
                .filter(|f| if has_ts { is_ts_file(f) } else { is_js_file(f) })
                .filter(|f| owner.get(f.as_path()) == Some(&config.as_path()))
                .min();
            if let Some(file) = first {
                selections.push((config.clone(), file.clone()));
            }
        }
        selections
    }

    /// Inside the worktree and in a directory the scan would have entered.
    fn eligible(&self, file: &Path) -> bool {
        file.strip_prefix(&self.root).is_ok_and(|rel| {
            rel.parent().is_some_and(|parent| {
                !in_node_modules(parent)
                    && parent
                        .components()
                        .all(|c| !c.as_os_str().to_string_lossy().starts_with('.'))
            })
        })
    }

    /// The former selection for a directory whose `--showConfig` failed: the
    /// first TypeScript source owned by the directory (below it, without
    /// deeper config directories); JavaScript only when no TypeScript source
    /// exists anywhere below it.
    fn legacy_pick(&self, dir: &Path) -> Option<PathBuf> {
        let owned = |list: &[PathBuf]| {
            list.iter()
                .find(|f| self.nearest_config_dir(f).map(|d| d.as_path()) == Some(dir))
                .cloned()
        };
        if let Some(file) = owned(&self.scan.ts) {
            return Some(file);
        }
        if self.scan.ts.iter().any(|f| f.starts_with(dir)) {
            return None;
        }
        owned(&self.scan.js)
    }
}

fn in_node_modules(rel: &Path) -> bool {
    rel.components().any(|c| c.as_os_str() == "node_modules")
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn is_ts_file(path: &Path) -> bool {
    is_source(&file_name(path))
}

fn is_js_file(path: &Path) -> bool {
    is_js_source(&file_name(path))
}

/// One file per project under `root`: the selection when every
/// `--showConfig` fails (the tests use it as that baseline).
/// A file belongs to its nearest ancestor directory holding a
/// `tsconfig.json` or `jsconfig.json` (a deeper project's files are not the
/// outer one's); declaration files (`.d.ts` / `.d.mts` / `.d.cts`) are
/// skipped, as they are usually generated or ambient and not the project's
/// own source.
#[cfg(test)]
pub(crate) fn pick_files(root: &Path) -> Vec<PathBuf> {
    let mut planner = Planner::new(root, scan(root));
    let mut results = Results::new();
    loop {
        match planner.step(&results) {
            Step::Done(files) => return files,
            Step::Need(configs) => {
                for config in configs {
                    results.insert(config, None);
                }
            }
        }
    }
}

fn is_source(name: &str) -> bool {
    [".ts", ".tsx", ".mts", ".cts"]
        .iter()
        .any(|ext| name.ends_with(ext))
        && !name.ends_with(".d.ts")
        && !name.ends_with(".d.mts")
        && !name.ends_with(".d.cts")
}

fn is_js_source(name: &str) -> bool {
    [".js", ".jsx", ".mjs", ".cjs"]
        .iter()
        .any(|ext| name.ends_with(ext))
}

/// The LSP `languageId` for a file picked by the [`Planner`].
pub(crate) fn language_id(file: &Path) -> &'static str {
    match file.extension().and_then(|e| e.to_str()) {
        Some("tsx") => "typescriptreact",
        Some("jsx") => "javascriptreact",
        Some("js" | "mjs" | "cjs") => "javascript",
        _ => "typescript",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn touch(root: &Path, rel: &str) {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn rel(root: &Path, files: Vec<PathBuf>) -> Vec<String> {
        files
            .into_iter()
            .map(|f| {
                f.strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect()
    }

    #[test]
    fn picks_the_first_source_of_each_project_and_skips_nested_ones() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "src/z.ts");
        touch(root, "src/b.tsx");
        touch(root, "src/a.d.ts");
        touch(root, "packages/a/tsconfig.json");
        touch(root, "packages/a/index.ts");
        touch(root, "packages/b/tsconfig.json");
        touch(root, "packages/b/src/y.ts");
        touch(root, "packages/b/src/x.ts");
        touch(root, "packages/b/node_modules/dep/index.ts");
        touch(root, ".hidden/tsconfig.json");
        touch(root, ".hidden/h.ts");
        touch(root, "node_modules/pkg/tsconfig.json");
        touch(root, "node_modules/pkg/p.ts");
        assert_eq!(
            rel(root, pick_files(root)),
            [
                // The root project owns everything not under a deeper one.
                "src/b.tsx",
                "packages/a/index.ts",
                "packages/b/src/x.ts",
            ]
        );
    }

    #[test]
    fn projects_past_the_cap_do_not_lend_their_files_to_an_ancestor() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "zzz.ts");
        for i in 0..MAX_PROJECTS {
            touch(root, &format!("p/{i:03}/tsconfig.json"));
            touch(root, &format!("p/{i:03}/a.ts"));
        }
        // Sorts after the root project and every `p/NNN`, so it is cut.
        touch(root, "q/tsconfig.json");
        touch(root, "q/a.ts");
        let picked = rel(root, pick_files(root));
        assert_eq!(picked.len(), MAX_PROJECTS);
        assert!(!picked.contains(&"q/a.ts".to_string()), "{picked:?}");
        // The root project's own file is still `zzz.ts`, not `q/a.ts`.
        assert_eq!(picked[0], "zzz.ts");
    }

    #[test]
    fn a_project_without_sources_and_sources_without_a_project_yield_nothing() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "empty/tsconfig.json");
        touch(root, "loose/a.ts");
        assert!(pick_files(root).is_empty());
    }

    #[test]
    fn a_jsconfig_alone_is_a_project_and_both_configs_count_once() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "a/jsconfig.json");
        touch(root, "a/index.mjs");
        touch(root, "b/tsconfig.json");
        touch(root, "b/jsconfig.json");
        touch(root, "b/x.ts");
        assert_eq!(rel(root, pick_files(root)), ["a/index.mjs", "b/x.ts"]);
    }

    #[test]
    fn a_javascript_only_project_picks_the_first_js_file_by_path() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "src/z.js");
        touch(root, "src/b.jsx");
        touch(root, "src/a.d.ts");
        touch(root, "src/c.cjs");
        assert_eq!(rel(root, pick_files(root)), ["src/b.jsx"]);
    }

    #[test]
    fn a_root_whose_typescript_is_all_in_nested_projects_is_not_warmed_for_its_js() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "eslint.config.js");
        touch(root, "packages/a/tsconfig.json");
        touch(root, "packages/a/x.ts");
        assert_eq!(rel(root, pick_files(root)), ["packages/a/x.ts"]);
    }

    #[test]
    fn mts_sources_count_as_typescript_and_declaration_files_do_not() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "eslint.config.js");
        touch(root, "a.d.mts");
        touch(root, "b.d.cts");
        touch(root, "z.mts");
        assert_eq!(rel(root, pick_files(root)), ["z.mts"]);
    }

    #[test]
    fn typescript_is_preferred_over_an_earlier_javascript_file() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "jsconfig.json");
        touch(root, "a.js");
        touch(root, "z.ts");
        assert_eq!(rel(root, pick_files(root)), ["z.ts"]);
    }

    #[test]
    fn language_ids_follow_the_extension() {
        for (file, id) in [
            ("a.ts", "typescript"),
            ("a.mts", "typescript"),
            ("a.cts", "typescript"),
            ("a.tsx", "typescriptreact"),
            ("a.js", "javascript"),
            ("a.mjs", "javascript"),
            ("a.cjs", "javascript"),
            ("a.jsx", "javascriptreact"),
        ] {
            assert_eq!(language_id(Path::new(file)), id, "{file}");
        }
    }

    // --- Planner (`--showConfig` results built in the tests) ---

    /// `--showConfig` stdout for `config_rel` (paths as tsc prints them,
    /// relative to the config's directory), parsed.
    fn show(
        root: &Path,
        config_rel: &str,
        files: &[&str],
        refs: &[&str],
    ) -> (PathBuf, Option<ShowConfig>) {
        let config = root.join(config_rel);
        let out = serde_json::json!({
            "compilerOptions": {},
            "references": refs.iter().map(|p| serde_json::json!({"path": p})).collect::<Vec<_>>(),
            "files": files,
        });
        let parsed = parse_show_config(&config, out.to_string().as_bytes()).unwrap();
        (config, Some(parsed))
    }

    /// Runs the planner to `Done` against `results` (a config absent from it
    /// counts as a failed `--showConfig`). Returns the picked files relative
    /// to `root`, every config that was asked for, and the number of rounds
    /// (`Need`s).
    fn run_rounds(
        root: &Path,
        results: Vec<(PathBuf, Option<ShowConfig>)>,
    ) -> (Vec<String>, Vec<String>, usize) {
        let all: Results = results.into_iter().collect();
        let mut planner = Planner::new(root, scan(root));
        let mut known = Results::new();
        let mut asked = Vec::new();
        let mut rounds = 0;
        loop {
            match planner.step(&known) {
                Step::Done(files) => return (rel(root, files), rel(root, asked), rounds),
                Step::Need(configs) => {
                    rounds += 1;
                    assert!(!configs.is_empty());
                    for config in configs {
                        assert!(!known.contains_key(&config), "asked twice: {config:?}");
                        known.insert(config.clone(), all.get(&config).cloned().unwrap_or(None));
                        asked.push(config);
                    }
                }
            }
        }
    }

    fn run(root: &Path, results: Vec<(PathBuf, Option<ShowConfig>)>) -> (Vec<String>, Vec<String>) {
        let (picked, asked, _) = run_rounds(root, results);
        (picked, asked)
    }

    #[test]
    fn a_file_outside_include_is_not_picked() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "app/tsconfig.json");
        touch(root, "app/scripts/build.ts");
        touch(root, "app/src/main.ts");
        let (picked, _) = run(
            root,
            vec![show(root, "app/tsconfig.json", &["./src/main.ts"], &[])],
        );
        assert_eq!(picked, ["app/src/main.ts"]);
    }

    #[test]
    fn every_reference_of_a_solution_is_warmed() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "lib/tsconfig.json");
        touch(root, "lib/src/a.ts");
        touch(root, "lib/src/a.spec.ts");
        let (picked, _) = run(
            root,
            vec![
                show(
                    root,
                    "lib/tsconfig.json",
                    &[],
                    &["./tsconfig.lib.json", "./tsconfig.spec.json"],
                ),
                show(root, "lib/tsconfig.lib.json", &["./src/a.ts"], &[]),
                show(root, "lib/tsconfig.spec.json", &["./src/a.spec.ts"], &[]),
            ],
        );
        assert_eq!(picked, ["lib/src/a.ts", "lib/src/a.spec.ts"]);
    }

    #[test]
    fn vites_default_solution_warms_app_and_node() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "vite.config.ts");
        touch(root, "src/App.tsx");
        touch(root, "src/main.tsx");
        let (picked, _) = run(
            root,
            vec![
                show(
                    root,
                    "tsconfig.json",
                    &[],
                    &["./tsconfig.app.json", "./tsconfig.node.json"],
                ),
                show(
                    root,
                    "tsconfig.app.json",
                    &["./src/App.tsx", "./src/main.tsx"],
                    &[],
                ),
                show(root, "tsconfig.node.json", &["./vite.config.ts"], &[]),
            ],
        );
        assert_eq!(picked, ["src/App.tsx", "vite.config.ts"]);
    }

    #[test]
    fn the_cap_cuts_a_whole_directory_and_asks_for_nothing_after_it() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let mut results = Vec::new();
        for i in 0..MAX_PROJECTS - 1 {
            touch(root, &format!("p/{i:03}/tsconfig.json"));
            results.push(show(
                root,
                &format!("p/{i:03}/tsconfig.json"),
                &["./a.ts"],
                &[],
            ));
        }
        touch(root, "r/tsconfig.json");
        results.push(show(
            root,
            "r/tsconfig.json",
            &[],
            &["./tsconfig.a.json", "./tsconfig.b.json"],
        ));
        results.push(show(root, "r/tsconfig.a.json", &["./a.ts"], &[]));
        results.push(show(root, "r/tsconfig.b.json", &["./b.ts"], &[]));
        for i in 0..20 {
            touch(root, &format!("s/{i:02}/tsconfig.json"));
            results.push(show(
                root,
                &format!("s/{i:02}/tsconfig.json"),
                &["./a.ts"],
                &[],
            ));
        }
        let (picked, asked) = run(root, results);
        assert_eq!(picked.len(), MAX_PROJECTS - 1);
        assert!(picked.iter().all(|f| f.starts_with("p/")), "{picked:?}");
        // Only the look-ahead reached past the cut.
        let after = asked.iter().filter(|c| c.starts_with("s/")).count();
        assert!(after <= MAX_PARALLEL, "{asked:?}");
        assert!(asked.contains(&"r/tsconfig.b.json".to_string()));
    }

    #[test]
    fn a_failed_show_config_falls_back_to_the_former_selection() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "ts/tsconfig.json");
        touch(root, "ts/z.ts");
        touch(root, "ts/a.js");
        touch(root, "ts/nested/tsconfig.json");
        touch(root, "ts/nested/0.ts");
        touch(root, "js/jsconfig.json");
        touch(root, "js/y.js");
        touch(root, "js/x.mjs");
        // Only `ts/nested` answers; the others fall back (JavaScript only for
        // `js`, which has no TypeScript below it).
        let (picked, _) = run(
            root,
            vec![show(root, "ts/nested/tsconfig.json", &["./0.ts"], &[])],
        );
        assert_eq!(picked, ["js/x.mjs", "ts/z.ts", "ts/nested/0.ts"]);
    }

    #[test]
    fn a_config_whose_files_are_only_javascript_picks_the_first_js() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "a/tsconfig.json");
        touch(root, "b/tsconfig.json");
        let (picked, _) = run(
            root,
            vec![
                show(root, "a/tsconfig.json", &["./z.js", "./m.mjs"], &[]),
                // TypeScript in `files`: JavaScript is not used.
                show(root, "b/tsconfig.json", &["./a.js", "./z.ts"], &[]),
            ],
        );
        assert_eq!(picked, ["a/m.mjs", "b/z.ts"]);
    }

    #[test]
    fn an_ancestor_config_does_not_warm_with_a_file_of_a_nearer_config() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "packages/a/tsconfig.json");
        let (picked, _) = run(
            root,
            vec![
                show(root, "tsconfig.json", &["./packages/a/x.ts"], &[]),
                show(root, "packages/a/tsconfig.json", &["./x.ts"], &[]),
            ],
        );
        assert_eq!(picked, ["packages/a/x.ts"]);
    }

    #[test]
    fn a_config_in_two_groups_is_picked_and_counted_once() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "packages/a/tsconfig.json");
        let (picked, _) = run(
            root,
            vec![
                show(root, "tsconfig.json", &[], &["./packages/a"]),
                show(root, "packages/a/tsconfig.json", &["./x.ts"], &[]),
            ],
        );
        assert_eq!(picked, ["packages/a/x.ts"]);

        // `a/tsconfig.json` lists a root file too, so the root's group takes
        // it (and counts it) first; its own directory must not count it again.
        // With 63 more directories the total is exactly the cap.
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let mut results = Vec::new();
        touch(root, "tsconfig.json");
        results.push(show(root, "tsconfig.json", &[], &["./a"]));
        touch(root, "a/tsconfig.json");
        results.push(show(root, "a/tsconfig.json", &["../y.ts", "./x.ts"], &[]));
        for i in 0..MAX_PROJECTS - 1 {
            touch(root, &format!("m/{i:03}/tsconfig.json"));
            results.push(show(
                root,
                &format!("m/{i:03}/tsconfig.json"),
                &["./a.ts"],
                &[],
            ));
        }
        let (picked, _) = run(root, results);
        assert_eq!(picked.len(), MAX_PROJECTS);
        assert_eq!(picked[0], "y.ts");
        assert_eq!(
            picked.last().unwrap(),
            &format!("m/{:03}/a.ts", MAX_PROJECTS - 2)
        );
    }

    #[test]
    fn a_solution_spanning_directories_is_cut_where_the_cap_falls() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        let mut results = vec![show(root, "tsconfig.json", &[], &["./x/a", "./x/z"])];
        let mut names = vec!["x/a".to_string()];
        names.extend((0..MAX_PROJECTS - 1).map(|i| format!("x/m{i:02}")));
        names.push("x/z".to_string());
        for name in &names {
            touch(root, &format!("{name}/tsconfig.json"));
            results.push(show(
                root,
                &format!("{name}/tsconfig.json"),
                &["./a.ts"],
                &[],
            ));
        }
        let (picked, _) = run(root, results);
        // `x/a` and 63 `x/mNN` reach the cap; `x/z` is not warmed.
        assert_eq!(picked.len(), MAX_PROJECTS);
        assert!(!picked.contains(&"x/z/a.ts".to_string()), "{picked:?}");
    }

    #[test]
    fn a_cut_directory_does_not_ask_for_a_nested_config() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let mut results = Vec::new();
        for i in 0..MAX_PROJECTS {
            touch(root, &format!("a/{i:03}/tsconfig.json"));
            results.push(show(
                root,
                &format!("a/{i:03}/tsconfig.json"),
                &["./x.ts"],
                &[],
            ));
        }
        touch(root, "b/tsconfig.json");
        results.push(show(root, "b/tsconfig.json", &["./c/x.ts", "./y.ts"], &[]));
        // Far enough after `b` to be outside the look-ahead.
        for i in 1..=MAX_PARALLEL + 2 {
            touch(root, &format!("b/a{i:02}/tsconfig.json"));
        }
        touch(root, "b/c/tsconfig.json");
        results.push(show(root, "b/c/tsconfig.json", &["./x.ts"], &[]));
        let (picked, asked) = run(root, results);
        assert_eq!(picked.len(), MAX_PROJECTS);
        assert!(
            !asked.contains(&"b/c/tsconfig.json".to_string()),
            "{asked:?}"
        );
    }

    #[test]
    fn independent_directories_are_asked_in_parallel_batches() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let mut results = Vec::new();
        for i in 0..MAX_PROJECTS {
            touch(root, &format!("p/{i:03}/tsconfig.json"));
            results.push(show(
                root,
                &format!("p/{i:03}/tsconfig.json"),
                &["./a.ts"],
                &[],
            ));
        }
        let (picked, _, rounds) = run_rounds(root, results);
        assert_eq!(picked.len(), MAX_PROJECTS);
        assert!(rounds <= 10, "{rounds} rounds");

        // After the cut only the look-ahead was asked for.
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        let mut results = Vec::new();
        for i in 0..MAX_PROJECTS + 30 {
            touch(root, &format!("p/{i:03}/tsconfig.json"));
            results.push(show(
                root,
                &format!("p/{i:03}/tsconfig.json"),
                &["./a.ts"],
                &[],
            ));
        }
        let (picked, asked, rounds) = run_rounds(root, results);
        assert_eq!(picked.len(), MAX_PROJECTS);
        assert!(
            asked.len() <= MAX_PROJECTS + MAX_PARALLEL,
            "{}",
            asked.len()
        );
        assert!(rounds <= 10, "{rounds} rounds");
    }

    #[test]
    fn a_monorepo_root_with_many_packages_takes_few_rounds() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        let refs: Vec<String> = (0..30).map(|i| format!("./packages/p{i:02}")).collect();
        let ref_strs: Vec<&str> = refs.iter().map(String::as_str).collect();
        let mut results = vec![show(root, "tsconfig.json", &[], &ref_strs)];
        for i in 0..30 {
            touch(root, &format!("packages/p{i:02}/tsconfig.json"));
            results.push(show(
                root,
                &format!("packages/p{i:02}/tsconfig.json"),
                &["./x.ts"],
                &[],
            ));
        }
        let (picked, _, rounds) = run_rounds(root, results);
        assert_eq!(picked.len(), 30);
        assert!(rounds <= 6, "{rounds} rounds");
    }

    #[test]
    fn a_failed_reference_is_not_warmed_and_its_references_are_not_asked() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "lib/tsconfig.json");
        let (picked, asked) = run(
            root,
            vec![
                show(
                    root,
                    "lib/tsconfig.json",
                    &[],
                    &["./tsconfig.lib.json", "./tsconfig.spec.json"],
                ),
                show(root, "lib/tsconfig.lib.json", &["./src/a.ts"], &[]),
                // tsconfig.spec.json fails (absent).
            ],
        );
        assert_eq!(picked, ["lib/src/a.ts"]);
        assert_eq!(asked.len(), 3, "{asked:?}");
    }

    #[test]
    fn a_failed_nested_origin_falls_back_without_the_ancestor_taking_its_files() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "packages/a/tsconfig.json");
        touch(root, "packages/a/x.ts");
        let (picked, _) = run(
            root,
            vec![show(
                root,
                "tsconfig.json",
                &["./root.ts", "./packages/a/x.ts"],
                &["./packages/a"],
            )],
        );
        assert_eq!(picked, ["root.ts", "packages/a/x.ts"]);
    }

    #[test]
    fn an_allowjs_root_listing_a_nested_packages_typescript_picks_nothing_itself() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "tsconfig.json");
        touch(root, "packages/a/tsconfig.json");
        let (picked, _) = run(
            root,
            vec![
                show(
                    root,
                    "tsconfig.json",
                    &["./root.js", "./packages/a/x.ts"],
                    &[],
                ),
                show(root, "packages/a/tsconfig.json", &["./x.ts"], &[]),
            ],
        );
        assert_eq!(picked, ["packages/a/x.ts"]);
    }

    #[test]
    fn configs_with_no_files_are_not_warmed() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        // An unresolved `extends` leaves `files` empty; a solution has none.
        touch(root, "a/tsconfig.json");
        touch(root, "a/x.ts");
        touch(root, "b/tsconfig.json");
        let (picked, _) = run(
            root,
            vec![
                show(root, "a/tsconfig.json", &[], &[]),
                show(root, "b/tsconfig.json", &[], &[]),
            ],
        );
        assert!(picked.is_empty(), "{picked:?}");
    }

    #[test]
    fn declarations_node_modules_and_outside_files_are_not_picked() {
        let dir = TempDir::new().unwrap();
        let root = dir.path();
        touch(root, "app/tsconfig.json");
        let (picked, asked) = run(
            root,
            vec![show(
                root,
                "app/tsconfig.json",
                &[
                    "../../outside/a.ts",
                    "./a.d.ts",
                    "./b.d.mts",
                    "./c.d.cts",
                    "./node_modules/pkg/d.ts",
                    "./.hidden/e.ts",
                    "./src/ok.ts",
                ],
                &[
                    "../../other/tsconfig.json",
                    "./node_modules/pkg/tsconfig.json",
                ],
            )],
        );
        assert_eq!(picked, ["app/src/ok.ts"]);
        assert_eq!(asked, ["app/tsconfig.json"]);
    }

    #[test]
    fn show_config_output_is_resolved_against_the_config_directory() {
        let config = Path::new("/w/pkg/tsconfig.json");
        let out = br#"{"files":["./a.ts","../shared/x.ts","src/./b.ts"],
            "references":[{"path":"./lib"},{"path":"../other/tsconfig.app.json"},{"path":"./"}]}"#;
        let show = parse_show_config(config, out).unwrap();
        assert_eq!(
            show.files,
            [
                PathBuf::from("/w/pkg/a.ts"),
                PathBuf::from("/w/shared/x.ts"),
                PathBuf::from("/w/pkg/src/b.ts"),
            ]
        );
        assert_eq!(
            show.references,
            [
                PathBuf::from("/w/pkg/lib/tsconfig.json"),
                PathBuf::from("/w/other/tsconfig.app.json"),
                PathBuf::from("/w/pkg/tsconfig.json"),
            ]
        );
    }

    #[test]
    fn show_config_without_files_or_with_bad_output() {
        let config = Path::new("/w/tsconfig.json");
        assert_eq!(
            parse_show_config(config, br#"{"files":["/abs/x.ts"]}"#)
                .unwrap()
                .files,
            [PathBuf::from("/abs/x.ts")]
        );
        assert_eq!(
            parse_show_config(config, br#"{"compilerOptions":{}}"#),
            Some(ShowConfig::default())
        );
        for bad in [
            &b"error TS5083: Cannot read file"[..],
            b"",
            b"[]",
            br#"{"files":"a.ts"}"#,
            br#"{"references":[{"nopath":1}]}"#,
            br#"{"files":[1]}"#,
        ] {
            assert_eq!(parse_show_config(config, bad), None, "{bad:?}");
        }
    }
}
