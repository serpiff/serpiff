//! Swift in an Xcode project (docs/design.md §8 "Swift" → "Xcode のプロジェクト",
//! Issue #276).
//!
//! sourcekit-lsp cannot read `.xcodeproj` / `.xcworkspace` by itself, so
//! before it starts serpiff builds the project with `xcodebuild`
//! ([`prepare`]), turns the build log into a `compile_commands.json` of its
//! own ([`entries_from_log`]) and points sourcekit-lsp at it. All of it lives
//! under the session's directory (`<xcode_data_root>/<session id>`), never in
//! the worktree.
//!
//! [`find_project`], the JSON readers, [`entries_from_log`] and
//! [`relative_path`] are pure (the log reader also reads the file lists and
//! checks the files it names) and unit tested; [`prepare`] runs the
//! commands, with the tools' names injectable for tests ([`Tools`]).

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::{
    SWIFT_PACKAGE_SEARCH_DEPTH, has_extension_ignoring_case, is_excluded_swift_search_dir,
    search_subdirs,
};

/// The `LspState::Failed` reason when Xcode itself is missing or unusable.
/// The web matches this exact text (docs/design.md §8 "Xcode が使えないとき"),
/// so it is part of the API.
pub const XCODE_REQUIRED_REASON: &str = "Xcode is required for Xcode projects";

/// The `LspState::Failed` reason when the whole preparation exceeded
/// [`BUILD_TIMEOUT`].
pub const TIMED_OUT_REASON: &str = "xcodebuild timed out";

/// How long the whole preparation (the scheme lookup and the build) may take
/// (docs/design.md §8 "準備中と停止").
pub const BUILD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// An Xcode project or workspace picked by [`find_project`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XcodeProject {
    pub path: PathBuf,
    pub kind: ProjectKind,
}

/// Declared in the order [`find_project`] prefers them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ProjectKind {
    Workspace,
    Project,
}

impl XcodeProject {
    /// The file name without its extension: the name a scheme must have to be
    /// picked ([`choose_scheme`]), and what `no scheme in <name>` says.
    pub fn name(&self) -> String {
        self.path
            .file_stem()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    /// `-workspace` / `-project`.
    fn flag(&self) -> &'static str {
        match self.kind {
            ProjectKind::Workspace => "-workspace",
            ProjectKind::Project => "-project",
        }
    }
}

/// `name`'s project kind, from its extension (ignoring ASCII case).
fn project_kind(name: &str) -> Option<ProjectKind> {
    if has_extension_ignoring_case(name, ".xcworkspace") {
        Some(ProjectKind::Workspace)
    } else if has_extension_ignoring_case(name, ".xcodeproj") {
        Some(ProjectKind::Project)
    } else {
        None
    }
}

/// The Xcode project a Swift session builds (docs/design.md §8 "Xcode のモード
/// にする条件"): the SHALLOWEST `.xcworkspace` / `.xcodeproj` at or below
/// `root` (in a directory up to [`SWIFT_PACKAGE_SEARCH_DEPTH`] levels down,
/// breadth first), a workspace before a project at the same depth, then by
/// path. The search is the Swift package search's (same excluded names,
/// same case rule, no symbolic links followed), and never descends into a
/// project or workspace — so the `project.xcworkspace` inside a `.xcodeproj`
/// is not counted. `None` if there is none. Synchronous (plain `std::fs`; the
/// caller runs it on a blocking thread).
pub fn find_project(root: &Path) -> Option<XcodeProject> {
    let mut level = vec![root.to_path_buf()];
    for _ in 0..=SWIFT_PACKAGE_SEARCH_DEPTH {
        let mut found = Vec::new();
        let mut next = Vec::new();
        for dir in &level {
            for sub in search_subdirs(dir, is_excluded_swift_search_dir) {
                let kind = sub
                    .file_name()
                    .and_then(|n| n.to_str())
                    .and_then(project_kind);
                match kind {
                    Some(kind) => found.push(XcodeProject { path: sub, kind }),
                    None => next.push(sub),
                }
            }
        }
        if let Some(best) = found
            .into_iter()
            .min_by(|a, b| (a.kind, &a.path).cmp(&(b.kind, &b.path)))
        {
            return Some(best);
        }
        level = next;
    }
    None
}

/// The first JSON value in `text` that parses, starting at a line that
/// begins with `{` or `[`: `xcodebuild -json` may print warning lines before
/// it, and those may start with a bracket too (`[MT] IDERunDestination: …`).
fn first_json(text: &str) -> Option<Value> {
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        if line.starts_with(['{', '[']) {
            let parsed = serde_json::Deserializer::from_str(&text[offset..])
                .into_iter::<Value>()
                .next();
            if let Some(Ok(value)) = parsed {
                return Some(value);
            }
        }
        offset += line.len();
    }
    None
}

/// The schemes of `xcodebuild -list -json`: `{"project": {"schemes": [...]}}`
/// or `{"workspace": {"schemes": [...]}}`. A project without any has no
/// `schemes` key at all, which is an empty list, not an error.
pub fn parse_schemes(output: &str) -> Result<Vec<String>, String> {
    let value = first_json(output).ok_or("could not read the output of xcodebuild -list")?;
    let container = value
        .get("workspace")
        .or_else(|| value.get("project"))
        .ok_or("could not read the output of xcodebuild -list")?;
    Ok(container
        .get("schemes")
        .and_then(Value::as_array)
        .map(|schemes| {
            schemes
                .iter()
                .filter_map(|s| s.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default())
}

/// The scheme to build: the one named like the project / workspace if there
/// is one, else the first by name (docs/design.md §8 "ビルド"). `None` when
/// there is no scheme.
pub fn choose_scheme(schemes: &[String], project_name: &str) -> Option<String> {
    if schemes.iter().any(|s| s == project_name) {
        return Some(project_name.to_string());
    }
    schemes.iter().min().cloned()
}

/// The first target's `SUPPORTED_PLATFORMS` out of
/// `xcodebuild -showBuildSettings -json`:
/// `[{"target": …, "buildSettings": {"SUPPORTED_PLATFORMS": "iphoneos iphonesimulator", …}}, …]`.
/// Empty when there is none.
pub fn parse_supported_platforms(output: &str) -> Result<String, String> {
    let value =
        first_json(output).ok_or("could not read the output of xcodebuild -showBuildSettings")?;
    Ok(value
        .as_array()
        .and_then(|targets| targets.first())
        .and_then(|target| target.get("buildSettings"))
        .and_then(|settings| settings.get("SUPPORTED_PLATFORMS"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string())
}

/// The `-destination` for `supported_platforms` (docs/design.md §8 "ビルド"):
/// the iOS Simulator if it is there, else macOS, else the
/// `unsupported platform: …` failure.
pub fn destination_for(supported_platforms: &str) -> Result<&'static str, String> {
    let has = |platform: &str| {
        supported_platforms
            .split_whitespace()
            .any(|p| p == platform)
    };
    if has("iphonesimulator") {
        Ok("generic/platform=iOS Simulator")
    } else if has("macosx") {
        Ok("generic/platform=macOS")
    } else {
        Err(format!("unsupported platform: {supported_platforms}"))
    }
}

/// Splits `text` into words the way a POSIX shell does (xcodebuild prints
/// the commands it ran with spaces and special characters backslash-escaped,
/// e.g. `-D_LIBCPP_HARDENING_MODE\=…`): whitespace separates, a backslash
/// quotes the next character, single quotes keep everything, and double
/// quotes keep everything but `\"`, `\\`, `\$` and `` \` ``. An unterminated
/// quote runs to the end.
pub fn shell_split(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut in_word = false;
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            c if c.is_whitespace() => {
                if in_word {
                    words.push(std::mem::take(&mut word));
                    in_word = false;
                }
            }
            '\\' => {
                in_word = true;
                if let Some(next) = chars.next() {
                    word.push(next);
                }
            }
            '\'' => {
                in_word = true;
                for next in chars.by_ref() {
                    if next == '\'' {
                        break;
                    }
                    word.push(next);
                }
            }
            '"' => {
                in_word = true;
                while let Some(next) = chars.next() {
                    match next {
                        '"' => break,
                        '\\' => match chars.next() {
                            Some(escaped @ ('"' | '\\' | '$' | '`')) => word.push(escaped),
                            Some(other) => {
                                word.push('\\');
                                word.push(other);
                            }
                            None => word.push('\\'),
                        },
                        other => word.push(other),
                    }
                }
            }
            c => {
                in_word = true;
                word.push(c);
            }
        }
    }
    if in_word {
        words.push(word);
    }
    words
}

/// One `compile_commands.json` entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub directory: String,
    pub file: String,
    pub arguments: Vec<String>,
}

/// The marker in front of a module's compile command in `xcodebuild`'s log.
const SWIFT_DRIVER_MARKER: &str = "builtin-SwiftDriver -- ";

/// The compile entries `xcodebuild`'s log holds (docs/design.md §8 "ビルド"):
/// for every `builtin-SwiftDriver -- <swiftc arguments>` line, whose working
/// directory is the `cd <dir>` line just before it in the same block, one
/// entry per `.swift` file in the `@…SwiftFileList` argument (one path per
/// line, shell-escaped like the log's own words). The arguments are kept as they are, the file-list one included —
/// the form sourcekit-lsp needs is one entry per file, not the module's
/// command with its list. Paths are canonicalized; a file that cannot be
/// (it is gone) is left out, and so is every later entry for a file already
/// seen. In log order.
pub fn entries_from_log(log: &str) -> Vec<Entry> {
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut directory: Option<String> = None;
    for line in log.lines() {
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            // Blocks are separated by a blank line: a `cd` belongs to its own.
            directory = None;
        } else if let Some(rest) = trimmed.strip_prefix("cd ") {
            directory = shell_split(rest).into_iter().next();
        } else if let Some(rest) = trimmed.strip_prefix(SWIFT_DRIVER_MARKER) {
            let Some(directory) = directory.as_deref() else {
                continue;
            };
            let arguments = shell_split(rest);
            let directory_path = serpiff_lsp::canonical_path(Path::new(directory));
            for list in arguments
                .iter()
                .filter_map(|a| a.strip_prefix('@'))
                .filter(|a| a.ends_with(".SwiftFileList"))
            {
                let Ok(text) = std::fs::read_to_string(directory_path.join(list)) else {
                    continue;
                };
                // One path per line, written the way the log writes them:
                // with a space (or another special character) escaped by a
                // backslash (measured, Xcode 27.0: `My\ App/DemoApp.swift`).
                for path in text
                    .lines()
                    .filter_map(|l| shell_split(l).into_iter().next())
                    .filter(|l| l.ends_with(".swift"))
                {
                    let file = serpiff_lsp::canonical_path(&directory_path.join(path));
                    if !file.is_file() {
                        continue;
                    }
                    let file = file.to_string_lossy().into_owned();
                    if !seen.insert(file.clone()) {
                        continue;
                    }
                    entries.push(Entry {
                        directory: directory_path.to_string_lossy().into_owned(),
                        file,
                        arguments: arguments.clone(),
                    });
                }
            }
        }
    }
    entries
}

/// `new` followed by whichever `previous` entries are for a file `new` has no
/// entry for and that still exists.
///
/// A build up to date skips the tasks of the modules it did not change, and
/// then its log has no compile command for them, so one build's log is not
/// the whole project's; the entries of the earlier builds are kept for them
/// (docs/design.md §8 "ビルド").
pub fn merge_entries(new: Vec<Entry>, previous: Vec<Entry>) -> Vec<Entry> {
    let known: HashSet<String> = new.iter().map(|e| e.file.clone()).collect();
    let mut merged = new;
    let mut seen = known;
    for entry in previous {
        if seen.contains(&entry.file) || !Path::new(&entry.file).is_file() {
            continue;
        }
        seen.insert(entry.file.clone());
        merged.push(entry);
    }
    merged
}

/// The first line of `log` with `error:` in it, trimmed.
pub fn first_error_line(log: &str) -> Option<&str> {
    log.lines()
        .map(str::trim)
        .find(|line| line.contains("error:"))
}

/// The path of `to` seen from the directory `from` (`../../data` for a
/// sibling's child). Both must be absolute and in canonical form; the result
/// is `.` when they are the same.
pub fn relative_path(from: &Path, to: &Path) -> PathBuf {
    let from: Vec<Component> = from.components().collect();
    let to: Vec<Component> = to.components().collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut result = PathBuf::new();
    for _ in common..from.len() {
        result.push("..");
    }
    for component in &to[common..] {
        result.push(component.as_os_str());
    }
    if result.as_os_str().is_empty() {
        result.push(".");
    }
    result
}

/// The architecture to build for: this Mac's (docs/design.md §8 "ビルド"),
/// as `ARCHS` spells it.
fn host_architecture() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        other => other,
    }
}

/// The names the preparation runs; replaced in tests.
#[derive(Debug, Clone)]
pub struct Tools {
    pub xcode_select: PathBuf,
    pub xcodebuild: PathBuf,
}

impl Default for Tools {
    fn default() -> Self {
        Tools {
            xcode_select: PathBuf::from("xcode-select"),
            xcodebuild: PathBuf::from("xcodebuild"),
        }
    }
}

/// What [`prepare`] builds, and where it puts it.
#[derive(Debug, Clone)]
pub struct Build {
    pub project: XcodeProject,
    /// The worktree: the build's working directory.
    pub root: PathBuf,
    /// `<xcode_data_root>/<session id>`: `dd/` (DerivedData), `build.log` and
    /// `compile_commands.json`.
    pub data_dir: PathBuf,
    pub tools: Tools,
    pub timeout: Duration,
    /// Where the build's processes are noted while it runs, so that the next
    /// start of serpiff can kill them if this one is cut short (docs/design.md
    /// §8 "Rust" → "止めきれなかった子孫を次の起動で片付ける").
    pub ledger: Option<Arc<serpiff_lsp::orphans::OrphanLedger>>,
}

impl Build {
    pub fn new(project: XcodeProject, root: PathBuf, data_dir: PathBuf) -> Self {
        Build {
            project,
            root,
            data_dir,
            tools: Tools::default(),
            timeout: BUILD_TIMEOUT,
            ledger: None,
        }
    }
}

/// Where xcodebuild writes `Package.resolved` for `project`: the project's
/// own workspace, or the workspace itself (measured, Xcode 27.0: `-list`,
/// `-showBuildSettings` and the build all write it when the project has a
/// remote package and none exists).
pub fn package_resolved_path(project: &XcodeProject) -> PathBuf {
    let base = match project.kind {
        ProjectKind::Project => project.path.join("project.xcworkspace"),
        ProjectKind::Workspace => project.path.clone(),
    };
    base.join("xcshareddata/swiftpm/Package.resolved")
}

/// What a file is, for telling it from another one put in its place: device,
/// inode, modification time and size.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    modified: Option<std::time::SystemTime>,
    len: u64,
}

impl FileIdentity {
    fn of(path: &Path) -> Option<FileIdentity> {
        let meta = path.symlink_metadata().ok()?;
        #[cfg(unix)]
        let (dev, ino) = {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        };
        Some(FileIdentity {
            #[cfg(unix)]
            dev,
            #[cfg(unix)]
            ino,
            modified: meta.modified().ok(),
            len: meta.len(),
        })
    }
}

/// The commit the worktree `root` is on (`git rev-parse HEAD`); `None` when
/// git cannot tell.
fn git_head(root: &Path) -> Option<String> {
    let output = std::process::Command::new("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())?;
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string()).filter(|h| !h.is_empty())
}

/// Whether git knows `path` (relative to the worktree `root`) as untracked:
/// `git ls-files --error-unmatch` exits 1 for a path it does not know. Any
/// other outcome -- tracked (0), not a repository or any other failure (128,
/// no git) -- is "not untracked": a file is only deleted when git says so.
fn is_untracked(root: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(root) else {
        return false;
    };
    std::process::Command::new("git")
        .args(["ls-files", "--error-unmatch", "--"])
        .arg(relative)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.code() == Some(1))
}

/// Keeps the worktree's `Package.resolved` as the preparation found it, when
/// dropped -- on every way out of [`run`]: done, failed, cancelled or timed
/// out (the guard is made before the first xcodebuild, so it is dropped after
/// the last one is killed). A worktree is never changed by reading it
/// (docs/design.md §1), and a changed file would make a clean worktree dirty
/// (an untracked one is new to git, a tracked one shows as modified), which
/// stops a managed worktree from following pushes (§27).
/// - A file xcodebuild created is removed.
/// - A file that was there has its bytes put back if a build changed them (a
///   stale committed one is rewritten by the resolver, measured), through a
///   temporary file and a rename.
///
/// Only the file xcodebuild left is touched: [`ResolvedFileGuard::record`]
/// notes its identity after each xcodebuild, and the drop acts only if it is
/// still that file (a head update's checkout, or the reader, may have put
/// another there meanwhile) and the worktree's HEAD is the one the guard saw
/// (a checkout's file would otherwise look like xcodebuild's once a later
/// xcodebuild had been recorded); a created file is also removed only if git
/// does not track it. The cost: a file xcodebuild rewrites after the last record,
/// in a run cut short, stays as it is. The empty directories xcodebuild leaves
/// are not removed: git does not see them.
struct ResolvedFileGuard {
    root: PathBuf,
    path: PathBuf,
    /// The bytes the file had before the first xcodebuild (`None`: there was
    /// no such file, or it could not be read).
    original: Option<Vec<u8>>,
    existed: bool,
    /// The worktree's HEAD when the guard was made: a head update's checkout
    /// during the preparation brings the next commit's file, which must not
    /// be taken for xcodebuild's (the identity noted after a later xcodebuild
    /// would match it), whether it is put back or removed.
    head: Option<String>,
    /// The file as the last xcodebuild left it (as it was, before the first).
    seen: Option<FileIdentity>,
}

impl ResolvedFileGuard {
    fn new(root: &Path, project: &XcodeProject) -> Self {
        let path = package_resolved_path(project);
        let existed = path.symlink_metadata().is_ok();
        let original = if existed {
            std::fs::read(&path).ok()
        } else {
            None
        };
        let seen = FileIdentity::of(&path);
        ResolvedFileGuard {
            root: root.to_path_buf(),
            path,
            original,
            existed,
            head: git_head(root),
            seen,
        }
    }

    /// Call after every xcodebuild.
    fn record(&mut self) {
        self.seen = FileIdentity::of(&self.path);
    }

    /// Puts `bytes` back as the file, keeping its permissions.
    fn restore(&self, bytes: &[u8]) {
        let mut tmp = self.path.clone().into_os_string();
        tmp.push(".serpiff-tmp");
        let tmp = PathBuf::from(tmp);
        let result = std::fs::write(&tmp, bytes).and_then(|()| {
            if let Ok(meta) = std::fs::metadata(&self.path) {
                let _ = std::fs::set_permissions(&tmp, meta.permissions());
            }
            std::fs::rename(&tmp, &self.path)
        });
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

impl Drop for ResolvedFileGuard {
    fn drop(&mut self) {
        let Some(seen) = self.seen.take() else {
            return;
        };
        if FileIdentity::of(&self.path).as_ref() != Some(&seen) {
            return;
        }
        // The head moved (or git cannot say): leave the file alone.
        if self.head.is_none() || git_head(&self.root) != self.head {
            return;
        }
        if self.existed {
            if let Some(original) = self.original.take()
                && std::fs::read(&self.path).is_ok_and(|now| now != original)
            {
                self.restore(&original);
            }
        } else if is_untracked(&self.root, &self.path) {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// The part of xcodebuild's message for a scheme that does not exist.
const NO_SUCH_SCHEME: &str = "does not contain a scheme";

const COMPILE_COMMANDS: &str = "compile_commands.json";
const BUILD_LOG: &str = "build.log";

/// The arguments sourcekit-lsp is started with in the Xcode mode, after
/// `config.toml`'s own (docs/design.md §8 "ビルド"): the compilation database
/// in `data_dir`, named by a path RELATIVE to the worktree — an absolute one
/// does not work (measured). Both are canonicalized first, so the result is
/// an outward `../../…` path when `data_dir` is outside the worktree.
pub fn sourcekit_lsp_args(root: &Path, data_dir: &Path) -> Vec<String> {
    let relative = relative_path(
        &serpiff_lsp::canonical_path(root),
        &serpiff_lsp::canonical_path(data_dir),
    );
    vec![
        "--default-workspace-type".to_string(),
        "compilationDatabase".to_string(),
        "--compilation-db-search-path".to_string(),
        relative.to_string_lossy().into_owned(),
    ]
}

/// Builds the project, writes `<data_dir>/compile_commands.json` from the
/// build's log, and answers the arguments for sourcekit-lsp
/// ([`sourcekit_lsp_args`]) — docs/design.md §8 "Xcode のプロジェクト". Xcode
/// itself is checked by [`check_xcode`] beforehand. `Err` is the reason the
/// entry is `Failed`:
/// - `no scheme in <name>` / `unsupported platform: …` / `xcodebuild failed:
///   …` (the scheme lookup failed, or the build left no Swift compile
///   command at all — its first `error:` line, else its exit status);
/// - [`TIMED_OUT_REASON`], after `build.timeout` for all of it.
///
/// The build's own exit status is not looked at: a build that failed in one
/// target still compiled the others, and what compiled is enough to answer
/// with. Every `xcodebuild` runs in a process group of its own, and dropping
/// this future (the entry was stopped, or the time is up) kills it with all
/// it started ([`RunningTree`]).
pub async fn prepare(build: Build) -> Result<Vec<String>, String> {
    let timeout = build.timeout;
    match tokio::time::timeout(timeout, run(build)).await {
        Ok(result) => result,
        Err(_) => Err(TIMED_OUT_REASON.to_string()),
    }
}

async fn run(build: Build) -> Result<Vec<String>, String> {
    tokio::fs::create_dir_all(&build.data_dir)
        .await
        .map_err(|e| format!("could not create {:?}: {e}", build.data_dir))?;
    let project = &build.project;
    // Before the first xcodebuild, and dropped after the last (see the type).
    let mut resolved = ResolvedFileGuard::new(&build.root, project);
    let name = project.name();
    let path = project.path.to_string_lossy().into_owned();
    // Every xcodebuild gets the session's DerivedData, so that none of them
    // leaves its logs and package checkouts in `~/Library/Developer/Xcode/
    // DerivedData` (the build's own `-derivedDataPath` is the same one).
    let derived_data = build.data_dir.join("dd");
    let derived_data_arg = derived_data.to_string_lossy().into_owned();

    // `-list` refuses `-derivedDataPath` unless a scheme is named too (and the
    // scheme must exist), so the one named like the project is tried first,
    // which is the one that gets picked anyway. Without such a scheme the
    // plain `-list` follows: it leaves a `<name>-<hash>` directory with its
    // package-resolution log in the user's DerivedData (measured).
    let first = capture(
        &build.tools.xcodebuild,
        &[
            "-list",
            "-json",
            project.flag(),
            &path,
            "-scheme",
            &name,
            "-derivedDataPath",
            &derived_data_arg,
        ],
        &build.root,
    )
    .await;
    resolved.record();
    let listing = match first {
        Ok(listing) => listing,
        // Only "there is no such scheme" is answered by the plain `-list`
        // (xcodebuild: error: The project named "X" does not contain a scheme
        // named "X". …); any other failure is the reason.
        Err(reason) if reason.contains(NO_SUCH_SCHEME) => {
            let plain = capture(
                &build.tools.xcodebuild,
                &["-list", "-json", project.flag(), &path],
                &build.root,
            )
            .await;
            resolved.record();
            plain?
        }
        Err(reason) => return Err(reason),
    };
    let schemes = parse_schemes(&listing)?;
    let scheme = choose_scheme(&schemes, &name).ok_or_else(|| format!("no scheme in {name}"))?;
    let settings = capture(
        &build.tools.xcodebuild,
        &[
            "-showBuildSettings",
            "-json",
            project.flag(),
            &path,
            "-scheme",
            &scheme,
            "-derivedDataPath",
            &derived_data_arg,
        ],
        &build.root,
    )
    .await;
    resolved.record();
    let settings = settings?;
    let destination = destination_for(&parse_supported_platforms(&settings)?)?;

    // What the earlier builds knew, read before this one overwrites the log:
    // a build that was cut short (a restart, a stop) still logged the
    // modules it had finished (see `merge_entries`). Written back to the
    // database at once, so that a second cut-short build, which truncates the
    // log again, does not lose them.
    let previous = {
        let data_dir = build.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            let previous = read_previous(&data_dir);
            if !previous.is_empty() {
                let _ = write_database(&data_dir, &previous);
            }
            previous
        })
        .await
        .unwrap_or_default()
    };

    let log_path = build.data_dir.join(BUILD_LOG);
    let log = std::fs::File::create(&log_path)
        .map_err(|e| format!("could not write {log_path:?}: {e}"))?;
    let log_for_stderr = log
        .try_clone()
        .map_err(|e| format!("could not write {log_path:?}: {e}"))?;
    let mut command = Command::new(&build.tools.xcodebuild);
    command
        .args(["build-for-testing", project.flag(), &path])
        .args(["-scheme", &scheme])
        .args(["-destination", destination])
        .arg("-derivedDataPath")
        .arg(&derived_data)
        .arg(format!("ARCHS={}", host_architecture()))
        .args([
            "ONLY_ACTIVE_ARCH=YES",
            "CODE_SIGNING_ALLOWED=NO",
            "COMPILER_INDEX_STORE_ENABLE=YES",
            "-skipPackagePluginValidation",
            "-skipMacroValidation",
        ])
        .current_dir(&build.root)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_for_stderr));
    let finished = run_tree(command, false, build.ledger.clone()).await;
    resolved.record();
    let status = finished
        .map_err(|e| format!("xcodebuild failed: could not run it: {e}"))?
        .status;

    let data_dir = build.data_dir.clone();
    let root = build.root.clone();
    tokio::task::spawn_blocking(move || finish(&root, &data_dir, previous, &status))
        .await
        .map_err(|e| format!("xcodebuild failed: {e}"))?
}

/// The compile entries kept from the earlier builds: the database they
/// wrote, then the log the last one (which may have been cut short) left.
fn read_previous(data_dir: &Path) -> Vec<Entry> {
    let from_log = std::fs::read(data_dir.join(BUILD_LOG))
        .map(|bytes| entries_from_log(&String::from_utf8_lossy(&bytes)))
        .unwrap_or_default();
    let from_database = std::fs::read(data_dir.join(COMPILE_COMMANDS))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<Entry>>(&bytes).ok())
        .unwrap_or_default();
    merge_entries(from_log, from_database)
}

/// Reads the finished build's log, writes the compilation database and
/// answers the sourcekit-lsp arguments, or `xcodebuild failed: …` when not a
/// single Swift compile command is known.
fn finish(
    root: &Path,
    data_dir: &Path,
    previous: Vec<Entry>,
    status: &std::process::ExitStatus,
) -> Result<Vec<String>, String> {
    let log = std::fs::read(data_dir.join(BUILD_LOG))
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .map_err(|e| format!("xcodebuild failed: could not read its log: {e}"))?;
    let entries = merge_entries(entries_from_log(&log), previous);
    if entries.is_empty() {
        let reason = match first_error_line(&log) {
            Some(line) => line.to_string(),
            None => describe_status(status),
        };
        return Err(format!("xcodebuild failed: {reason}"));
    }
    write_database(data_dir, &entries)?;
    Ok(sourcekit_lsp_args(root, data_dir))
}

/// Writes `entries` as `<data_dir>/compile_commands.json`, through a
/// temporary file so that a sourcekit-lsp reading the old copy never sees a
/// half-written one.
fn write_database(data_dir: &Path, entries: &[Entry]) -> Result<(), String> {
    let bytes = serde_json::to_vec(entries)
        .map_err(|e| format!("could not write {COMPILE_COMMANDS}: {e}"))?;
    let tmp = data_dir.join(format!("{COMPILE_COMMANDS}.tmp"));
    let dest = data_dir.join(COMPILE_COMMANDS);
    std::fs::write(&tmp, bytes)
        .and_then(|()| std::fs::rename(&tmp, &dest))
        .map_err(|e| format!("could not write {dest:?}: {e}"))
}

/// `exit code 65` / `terminated by signal 9`.
fn describe_status(status: &std::process::ExitStatus) -> String {
    if let Some(code) = status.code() {
        return format!("exit code {code}");
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return format!("terminated by signal {signal}");
        }
    }
    "terminated".to_string()
}

/// [`XCODE_REQUIRED_REASON`] unless `xcode-select -p` names an Xcode app's
/// developer directory and `xcodebuild -version` succeeds. Blocking (two
/// short commands): the launch resolver runs it before anything is built, so
/// a Mac without Xcode is told so at once.
pub fn check_xcode(tools: &Tools) -> Result<(), String> {
    let run = |tool: &Path, arg: &str| {
        std::process::Command::new(tool)
            .arg(arg)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|output| output.status.success())
    };
    let selected = run(&tools.xcode_select, "-p").ok_or(XCODE_REQUIRED_REASON)?;
    if !String::from_utf8_lossy(&selected.stdout)
        .trim_end()
        .ends_with(".app/Contents/Developer")
    {
        return Err(XCODE_REQUIRED_REASON.to_string());
    }
    run(&tools.xcodebuild, "-version")
        .map(|_| ())
        .ok_or_else(|| XCODE_REQUIRED_REASON.to_string())
}

/// Runs `xcodebuild` with `args` in `cwd` and answers its standard output;
/// `xcodebuild failed: …` when it does not succeed.
async fn capture(tool: &Path, args: &[&str], cwd: &Path) -> Result<String, String> {
    let mut command = Command::new(tool);
    command.args(args).current_dir(cwd);
    let output = run_tree(command, true, None)
        .await
        .map_err(|e| format!("xcodebuild failed: could not run it: {e}"))?;
    if output.status.success() {
        return Ok(output.stdout);
    }
    let reason = first_error_line(&output.stderr)
        .or_else(|| first_error_line(&output.stdout))
        .map(str::to_string)
        .unwrap_or_else(|| describe_status(&output.status));
    Err(format!("xcodebuild failed: {reason}"))
}

/// A finished command's standard streams (those that were piped).
struct Finished {
    status: std::process::ExitStatus,
    stdout: String,
    stderr: String,
}

/// How often a running build's descendants are noted in the orphan ledger.
const LEDGER_NOTE_INTERVAL: Duration = Duration::from_secs(1);

/// Kills a command's whole process tree when dropped, unless it finished by
/// itself ([`RunningTree::finished`]): the group it was started in, plus its
/// descendants noted just before -- they are NOT in that group. `xcodebuild`
/// runs its build in `SWBBuildService` and that runs `swift-frontend`, each a
/// group leader of its own (measured, 2026-10-12: a group kill alone leaves
/// them to notice the closed pipe by themselves), so the descendants are
/// walked by their parents the way Rust's are (docs/design.md §8 "Rust" →
/// "止めるときの子プロセス").
///
/// With a ledger the process is registered in it and its descendants are
/// noted every [`LEDGER_NOTE_INTERVAL`], so a serpiff that is killed outright
/// leaves the next start something to kill (docs/design.md §8 "Rust" →
/// "止めきれなかった子孫を次の起動で片付ける").
struct RunningTree {
    pid: Option<u32>,
    guard: Option<serpiff_lsp::process_tree::ProcessTreeGuard>,
    ledger: Option<(
        Arc<serpiff_lsp::orphans::OrphanLedger>,
        serpiff_lsp::orphans::ProcId,
    )>,
}

impl RunningTree {
    fn new(
        child: &tokio::process::Child,
        ledger: Option<Arc<serpiff_lsp::orphans::OrphanLedger>>,
    ) -> Self {
        let pid = child.id();
        let ledger = ledger
            .zip(pid)
            .and_then(|(ledger, pid)| Some((Arc::clone(&ledger), ledger.register(pid)?)));
        RunningTree {
            pid,
            guard: Some(serpiff_lsp::process_tree::ProcessTreeGuard::new(child)),
            ledger,
        }
    }

    /// Notes the process's current descendants in the ledger (if any).
    async fn note(&self) {
        let (Some(pid), Some((ledger, root))) = (self.pid, self.ledger.clone()) else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || {
            let now = serpiff_lsp::process_tree::DescendantSet::capture(pid);
            ledger.note(root, &now);
        })
        .await;
    }

    /// The command finished by itself: its group is not killed (nothing in
    /// it is the build's any more), and the ledger forgets it -- which kills
    /// whatever of the noted processes is still alive.
    async fn finished(mut self) {
        if let Some(guard) = self.guard.take() {
            // `ProcessTreeGuard` kills the group when dropped.
            std::mem::forget(guard);
        }
        if let Some((ledger, root)) = self.ledger.take() {
            let _ = tokio::task::spawn_blocking(move || {
                ledger.forget(root, serpiff_lsp::process_tree::DescendantSet::default())
            })
            .await;
        }
    }
}

impl Drop for RunningTree {
    fn drop(&mut self) {
        let Some(guard) = self.guard.take() else {
            return;
        };
        // Noted before the group goes: once the parent is dead the rest can
        // no longer be found from it.
        let noted = self
            .pid
            .map(serpiff_lsp::process_tree::DescendantSet::capture)
            .unwrap_or_default();
        guard.kill();
        match self.ledger.take() {
            Some((ledger, root)) => ledger.forget(root, noted),
            None => noted.kill_survivors(),
        }
    }
}

/// Runs `command` (its standard input closed; its output piped and read to
/// the end when `piped`, else as the caller set it -- the build's log) in a
/// process group of its own, and kills the whole tree if this future is
/// dropped first.
async fn run_tree(
    mut command: Command,
    piped: bool,
    ledger: Option<Arc<serpiff_lsp::orphans::OrphanLedger>>,
) -> std::io::Result<Finished> {
    command.stdin(Stdio::null()).kill_on_drop(true);
    if piped {
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
    }
    serpiff_lsp::process_tree::isolate_process_tree(&mut command);
    let mut child = command.spawn()?;
    let tree = RunningTree::new(&child, ledger);
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let wait = async {
        let mut interval = tokio::time::interval(LEDGER_NOTE_INTERVAL);
        let exit = child.wait();
        tokio::pin!(exit);
        loop {
            tokio::select! {
                status = &mut exit => break status,
                _ = interval.tick() => tree.note().await,
            }
        }
    };
    let (stdout, stderr, status) = tokio::join!(read_all(stdout), read_all(stderr), wait);
    let status = status?;
    tree.finished().await;
    Ok(Finished {
        status,
        stdout,
        stderr,
    })
}

async fn read_all<R: tokio::io::AsyncRead + Unpin>(stream: Option<R>) -> String {
    let Some(mut stream) = stream else {
        return String::new();
    };
    let mut bytes = Vec::new();
    let _ = stream.read_to_end(&mut bytes).await;
    String::from_utf8_lossy(&bytes).into_owned()
}

// Xcode is not offered on Windows (docs/design.md §109), and these tests build
// Unix paths and file names.
#[cfg(all(test, not(windows)))]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn mkdir(path: &Path) {
        std::fs::create_dir_all(path).unwrap();
    }

    /// An empty commit in the repository at `root`.
    fn git_commit(root: &Path) {
        assert!(
            std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(["commit", "-q", "--allow-empty", "-m", "c"])
                .current_dir(root)
                .status()
                .unwrap()
                .success()
        );
    }

    fn found(root: &Path) -> Option<String> {
        find_project(root).map(|p| {
            p.path
                .strip_prefix(root)
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
    }

    // ---- find_project ----

    #[test]
    fn a_project_directly_under_the_root_is_found_even_beside_a_package() {
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("Demo.xcodeproj"));
        touch(&tmp.path().join("Package.swift"));
        let project = find_project(tmp.path()).unwrap();
        assert_eq!(project.kind, ProjectKind::Project);
        assert_eq!(project.name(), "Demo");
        assert_eq!(project.flag(), "-project");
    }

    #[test]
    fn nothing_is_found_without_a_project() {
        let tmp = TempDir::new().unwrap();
        touch(&tmp.path().join("Package.swift"));
        mkdir(&tmp.path().join("Sources"));
        assert_eq!(find_project(tmp.path()), None);
        assert_eq!(find_project(&tmp.path().join("missing")), None);
    }

    #[test]
    fn the_shallowest_project_wins() {
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("a/b/Deep.xcodeproj"));
        mkdir(&tmp.path().join("z/Shallow.xcodeproj"));
        assert_eq!(found(tmp.path()).as_deref(), Some("z/Shallow.xcodeproj"));
    }

    #[test]
    fn at_one_depth_a_workspace_comes_before_a_project_and_then_names_decide() {
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("A.xcodeproj"));
        mkdir(&tmp.path().join("C.xcodeproj"));
        mkdir(&tmp.path().join("Z.xcworkspace"));
        mkdir(&tmp.path().join("M.xcworkspace"));
        let project = find_project(tmp.path()).unwrap();
        assert_eq!(project.kind, ProjectKind::Workspace);
        assert_eq!(project.name(), "M");
        assert_eq!(project.flag(), "-workspace");

        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("B.xcodeproj"));
        mkdir(&tmp.path().join("A.xcodeproj"));
        assert_eq!(found(tmp.path()).as_deref(), Some("A.xcodeproj"));
    }

    #[test]
    fn the_search_goes_four_levels_down_and_no_further() {
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("a/b/c/d/Four.xcodeproj"));
        assert_eq!(found(tmp.path()).as_deref(), Some("a/b/c/d/Four.xcodeproj"));
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("a/b/c/d/e/Five.xcodeproj"));
        assert_eq!(find_project(tmp.path()), None);
    }

    #[test]
    fn a_workspace_inside_a_project_is_not_counted_and_nothing_inside_is_searched() {
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("Demo.xcodeproj/project.xcworkspace"));
        mkdir(&tmp.path().join("Demo.xcodeproj/Inner/Hidden.xcodeproj"));
        mkdir(&tmp.path().join("Other.xcworkspace/Nested.xcodeproj"));
        // The project is at depth 1 like the workspace beside it; the
        // workspace wins, and neither's insides are candidates.
        assert_eq!(found(tmp.path()).as_deref(), Some("Other.xcworkspace"));
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("Demo.xcodeproj/project.xcworkspace"));
        assert_eq!(found(tmp.path()).as_deref(), Some("Demo.xcodeproj"));
    }

    #[test]
    fn excluded_and_hidden_directories_are_not_searched_ignoring_case() {
        let tmp = TempDir::new().unwrap();
        for dir in [
            "Pods",
            "Carthage",
            "node_modules",
            "Build",
            "DerivedData",
            "SourcePackages",
            "target",
            ".git",
        ] {
            mkdir(&tmp.path().join(dir).join("X.xcodeproj"));
        }
        assert_eq!(find_project(tmp.path()), None);
        mkdir(&tmp.path().join("ok/X.xcodeproj"));
        assert_eq!(found(tmp.path()).as_deref(), Some("ok/X.xcodeproj"));
    }

    #[test]
    fn the_extension_is_compared_ignoring_case() {
        let tmp = TempDir::new().unwrap();
        mkdir(&tmp.path().join("Demo.XCODEPROJ"));
        assert_eq!(found(tmp.path()).as_deref(), Some("Demo.XCODEPROJ"));
    }

    #[cfg(unix)]
    #[test]
    fn symbolic_links_are_not_followed() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().join("wt");
        let outside = tmp.path().join("outside");
        mkdir(&outside.join("Linked.xcodeproj"));
        mkdir(&root);
        std::os::unix::fs::symlink(&outside, root.join("link")).unwrap();
        std::os::unix::fs::symlink(outside.join("Linked.xcodeproj"), root.join("L.xcodeproj"))
            .unwrap();
        assert_eq!(find_project(&root), None);
    }

    // ---- JSON ----

    #[test]
    fn schemes_are_read_from_a_project_or_a_workspace() {
        let project = r#"{"project":{"configurations":["Debug"],"name":"Demo","schemes":["Demo","FeatureA"],"targets":["Demo"]}}"#;
        assert_eq!(parse_schemes(project).unwrap(), ["Demo", "FeatureA"]);
        let workspace = r#"{"workspace":{"name":"W","schemes":["App","Kit"]}}"#;
        assert_eq!(parse_schemes(workspace).unwrap(), ["App", "Kit"]);
        // Without any scheme the key is absent.
        assert!(
            parse_schemes(r#"{"project":{"name":"Demo"}}"#)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn a_line_before_the_json_and_garbage_are_handled() {
        let noisy =
            "2026-10-12 xcodebuild[1:2] warning: something\n{\"project\":{\"schemes\":[\"A\"]}}\n";
        assert_eq!(parse_schemes(noisy).unwrap(), ["A"]);
        assert!(parse_schemes("xcodebuild: error: nope").is_err());
        assert!(parse_schemes("{\"neither\":1}").is_err());
        assert!(parse_supported_platforms("").is_err());
    }

    #[test]
    fn a_warning_that_starts_with_a_bracket_does_not_hide_the_json() {
        let noisy = "[MT] IDERunDestination: Supported platforms is empty\n{\"project\":{\"schemes\":[\"A\"]}}\n";
        assert_eq!(parse_schemes(noisy).unwrap(), ["A"]);
        let noisy =
            "{not json at all\n[{\"buildSettings\":{\"SUPPORTED_PLATFORMS\":\"macosx\"}}]\n";
        assert_eq!(parse_supported_platforms(noisy).unwrap(), "macosx");
    }

    #[test]
    fn the_scheme_named_like_the_project_comes_first_then_the_first_by_name() {
        let schemes = |names: &[&str]| names.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            choose_scheme(&schemes(&["A", "Demo", "B"]), "Demo").as_deref(),
            Some("Demo")
        );
        assert_eq!(
            choose_scheme(&schemes(&["Zed", "Alpha", "Mid"]), "Demo").as_deref(),
            Some("Alpha")
        );
        assert_eq!(choose_scheme(&[], "Demo"), None);
    }

    #[test]
    fn the_first_targets_platforms_pick_the_destination() {
        let settings = r#"[
            {"action":"build","target":"Demo","buildSettings":{"SUPPORTED_PLATFORMS":"iphoneos iphonesimulator","SDKROOT":"iphoneos"}},
            {"target":"Other","buildSettings":{"SUPPORTED_PLATFORMS":"macosx"}}
        ]"#;
        let platforms = parse_supported_platforms(settings).unwrap();
        assert_eq!(platforms, "iphoneos iphonesimulator");
        assert_eq!(
            destination_for(&platforms).unwrap(),
            "generic/platform=iOS Simulator"
        );
        assert_eq!(destination_for("macosx").unwrap(), "generic/platform=macOS");
        // The simulator wins when both are there.
        assert_eq!(
            destination_for("macosx iphonesimulator").unwrap(),
            "generic/platform=iOS Simulator"
        );
        assert_eq!(
            destination_for("watchos watchsimulator").unwrap_err(),
            "unsupported platform: watchos watchsimulator"
        );
        // No target at all: nothing is supported.
        let none = parse_supported_platforms("[]").unwrap();
        assert_eq!(
            destination_for(&none).unwrap_err(),
            "unsupported platform: "
        );
    }

    // ---- shell words ----

    #[test]
    fn shell_split_follows_the_shell() {
        assert_eq!(shell_split("a  b\tc"), ["a", "b", "c"]);
        assert_eq!(
            shell_split(r"-Xcc -D_LIBCPP_HARDENING_MODE\=_LIBCPP_HARDENING_MODE_DEBUG"),
            [
                "-Xcc",
                "-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_DEBUG"
            ]
        );
        assert_eq!(
            shell_split(r"/Users/me/My\ App/Sources/File\ One.swift x"),
            ["/Users/me/My App/Sources/File One.swift", "x"]
        );
        assert_eq!(
            shell_split(r#"'a b' "c d" e"f g"h -DS\=\"x\""#),
            ["a b", "c d", "ef gh", "-DS=\"x\""]
        );
        assert_eq!(shell_split(r#""a\"b\\c\$d\e""#), ["a\"b\\c$d\\e"]);
        assert_eq!(shell_split(r#"x "unterminated y"#), ["x", "unterminated y"]);
        assert_eq!(shell_split("''"), [""]);
        assert!(shell_split("   ").is_empty());
    }

    // ---- the log ----

    /// The excerpt of a real `xcodebuild build-for-testing` log (Xcode 27.0,
    /// the demo app with two local packages), `{ROOT}` / `{DATA}` standing
    /// for the worktree and the data directory.
    const LOG: &str = include_str!("fixtures/xcode-build-for-testing.log");

    struct Env {
        _tmp: TempDir,
        root: PathBuf,
        data: PathBuf,
    }

    impl Env {
        /// A worktree with the demo app's four Swift files, and a data
        /// directory with the file lists the log names.
        fn new() -> Env {
            let tmp = TempDir::new().unwrap();
            let base = serpiff_lsp::canonical_path(tmp.path());
            let root = base.join("wt");
            let data = base.join("data/1");
            for file in [
                "App/DemoApp.swift",
                "App/Helper.swift",
                "Packages/FeatureA/Sources/FeatureA/Greeter.swift",
                "Packages/FeatureB/Sources/FeatureB/Counter.swift",
            ] {
                touch(&root.join(file));
            }
            mkdir(&root.join("Demo.xcodeproj"));
            // A worktree is a git repository with a commit (the guard asks git).
            assert!(
                std::process::Command::new("git")
                    .args(["init", "-q"])
                    .arg(&root)
                    .status()
                    .unwrap()
                    .success()
            );
            git_commit(&root);
            let env = Env {
                _tmp: tmp,
                root,
                data,
            };
            env.write_file_lists();
            env
        }

        fn write_file_lists(&self) {
            let intermediates = self.data.join("dd/Build/Intermediates.noindex");
            let lists = [
                (
                    "FeatureA.build/Debug-iphonesimulator/FeatureA-t.build/Objects-normal/arm64/FeatureA.SwiftFileList",
                    "Packages/FeatureA/Sources/FeatureA/Greeter.swift",
                ),
                (
                    "FeatureB.build/Debug-iphonesimulator/FeatureB-t.build/Objects-normal/arm64/FeatureB.SwiftFileList",
                    "Packages/FeatureB/Sources/FeatureB/Counter.swift",
                ),
            ];
            for (list, source) in lists {
                let path = intermediates.join(list);
                mkdir(path.parent().unwrap());
                std::fs::write(path, format!("{}\n", self.root.join(source).display())).unwrap();
            }
            let demo = intermediates
                .join("Demo.build/Debug-iphonesimulator/Demo.build/Objects-normal/arm64/Demo.SwiftFileList");
            mkdir(demo.parent().unwrap());
            std::fs::write(
                demo,
                format!(
                    "{}\n{}\n",
                    self.root.join("App/DemoApp.swift").display(),
                    self.root.join("App/Helper.swift").display()
                ),
            )
            .unwrap();
        }

        fn log(&self) -> String {
            LOG.replace("{ROOT}", &self.root.to_string_lossy())
                .replace("{DATA}", &self.data.to_string_lossy())
        }

        fn file(&self, relative: &str) -> String {
            self.root.join(relative).to_string_lossy().into_owned()
        }
    }

    #[test]
    fn the_log_gives_one_entry_per_swift_file_with_the_modules_arguments() {
        let env = Env::new();
        let entries = entries_from_log(&env.log());
        let files: Vec<&str> = entries.iter().map(|e| e.file.as_str()).collect();
        assert_eq!(
            files,
            [
                env.file("Packages/FeatureA/Sources/FeatureA/Greeter.swift"),
                env.file("Packages/FeatureB/Sources/FeatureB/Counter.swift"),
                env.file("App/DemoApp.swift"),
                env.file("App/Helper.swift"),
            ]
        );
        // The directory is the `cd` line just before the command's.
        assert_eq!(
            entries[0].directory,
            env.root.join("Demo.xcodeproj").to_string_lossy()
        );
        assert_eq!(entries[2].directory, env.root.to_string_lossy());
        // The arguments are the module's, shell-split, as they are --
        // the file list argument included.
        let args = &entries[0].arguments;
        assert!(args[0].ends_with("/usr/bin/swiftc"), "{args:?}");
        assert!(args.windows(2).any(|w| w == ["-module-name", "FeatureA"]));
        assert!(args.contains(&"-parse-as-library".to_string()));
        assert!(
            args.iter()
                .any(|a| a.starts_with('@') && a.ends_with("FeatureA.SwiftFileList"))
        );
        assert!(args.windows(2).any(|w| {
            w[0] == "-Xcc" && w[1] == "-D_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_DEBUG"
        }));
        let index_store = args.iter().position(|a| a == "-index-store-path").unwrap();
        assert!(args[index_store + 1].ends_with("/dd/Index.noindex/DataStore"));
        // Both files of the app share their module's command.
        assert_eq!(entries[2].arguments, entries[3].arguments);
        assert!(
            entries[2]
                .arguments
                .windows(2)
                .any(|w| w == ["-module-name", "Demo"])
        );
    }

    #[test]
    fn a_file_already_seen_is_not_entered_again() {
        let env = Env::new();
        let log = env.log();
        assert_eq!(entries_from_log(&format!("{log}\n{log}")).len(), 4);
    }

    #[test]
    fn missing_files_and_commands_without_a_directory_are_left_out() {
        let env = Env::new();
        std::fs::remove_file(env.root.join("App/Helper.swift")).unwrap();
        assert_eq!(entries_from_log(&env.log()).len(), 3);

        // The `cd` belongs to its own block: after a blank line, none is known.
        let log = "SwiftDriver X\n    cd /tmp\n\n    builtin-SwiftDriver -- swiftc @/nope/X.SwiftFileList\n";
        assert!(entries_from_log(log).is_empty());
        assert!(entries_from_log("").is_empty());
    }

    #[test]
    fn escaped_spaces_in_the_directory_and_the_list_path_are_read() {
        let tmp = TempDir::new().unwrap();
        let base = serpiff_lsp::canonical_path(tmp.path()).join("My App");
        touch(&base.join("File One.swift"));
        let escaped = base.to_string_lossy().replace(' ', "\\ ");
        // The file list is written like the log: spaces escaped by a
        // backslash (Xcode 27.0, a worktree in `My Dir/` with sources in
        // `My App/`: `…/My\ Dir/ws9/My\ App/DemoApp.swift`).
        std::fs::write(
            base.join("M.SwiftFileList"),
            format!("{escaped}/File\\ One.swift\n"),
        )
        .unwrap();
        let log = format!(
            "SwiftDriver M normal arm64\n    cd {escaped}\n    builtin-SwiftDriver -- /x/swiftc -module-name M @{escaped}/M.SwiftFileList -DX\\=1\n"
        );
        let entries = entries_from_log(&log);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].directory, base.to_string_lossy());
        assert_eq!(
            entries[0].file,
            base.join("File One.swift").to_string_lossy()
        );
        assert_eq!(
            entries[0].arguments,
            [
                "/x/swiftc".to_string(),
                "-module-name".to_string(),
                "M".to_string(),
                format!("@{}/M.SwiftFileList", base.display()),
                "-DX=1".to_string(),
            ]
        );
    }

    #[test]
    fn earlier_entries_fill_in_for_modules_a_build_did_not_log() {
        let tmp = TempDir::new().unwrap();
        let (a, b, gone) = (
            tmp.path().join("a.swift"),
            tmp.path().join("b.swift"),
            tmp.path().join("gone.swift"),
        );
        touch(&a);
        touch(&b);
        let entry = |file: &Path, flag: &str| Entry {
            directory: "/d".to_string(),
            file: file.to_string_lossy().into_owned(),
            arguments: vec![flag.to_string()],
        };
        let merged = merge_entries(
            vec![entry(&a, "new")],
            vec![
                entry(&a, "old"),
                entry(&b, "old"),
                entry(&gone, "old"),
                entry(&b, "older"),
            ],
        );
        assert_eq!(merged, vec![entry(&a, "new"), entry(&b, "old")]);
    }

    #[test]
    fn the_first_error_line_is_trimmed() {
        let log = "note: x\n/p/Helper.swift:2:23: error: cannot find 'undefinedThing' in scope\n    error: second\n";
        assert_eq!(
            first_error_line(log),
            Some("/p/Helper.swift:2:23: error: cannot find 'undefinedThing' in scope")
        );
        assert_eq!(first_error_line("all good\n"), None);
    }

    // ---- paths ----

    #[test]
    fn relative_paths_go_up_and_down() {
        let rel = |from: &str, to: &str| relative_path(Path::new(from), Path::new(to));
        assert_eq!(rel("/a/b/wt", "/a/b/data/1"), Path::new("../data/1"));
        assert_eq!(
            rel(
                "/home/u/orca/workspaces/r/wt",
                "/home/u/.local/share/serpiff/xcode/7"
            ),
            Path::new("../../../../.local/share/serpiff/xcode/7")
        );
        assert_eq!(rel("/a/wt", "/a/wt/inner/x"), Path::new("inner/x"));
        assert_eq!(rel("/a/wt", "/a/wt"), Path::new("."));
        assert_eq!(rel("/a/wt", "/b"), Path::new("../../b"));
    }

    #[test]
    fn package_resolved_is_in_the_projects_or_the_workspaces_swiftpm_directory() {
        let at = |path: &str, kind| {
            package_resolved_path(&XcodeProject {
                path: PathBuf::from(path),
                kind,
            })
        };
        assert_eq!(
            at("/wt/App.xcodeproj", ProjectKind::Project),
            Path::new(
                "/wt/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved"
            )
        );
        assert_eq!(
            at("/wt/App.xcworkspace", ProjectKind::Workspace),
            Path::new("/wt/App.xcworkspace/xcshareddata/swiftpm/Package.resolved")
        );
    }

    #[test]
    fn the_sourcekit_lsp_arguments_name_the_data_directory_relative_to_the_worktree() {
        let env = Env::new();
        mkdir(&env.data);
        assert_eq!(
            sourcekit_lsp_args(&env.root, &env.data),
            [
                "--default-workspace-type",
                "compilationDatabase",
                "--compilation-db-search-path",
                "../data/1"
            ]
        );
    }

    // ---- prepare, with fake tools ----

    #[cfg(unix)]
    mod fake_tools {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        /// What the fake `xcodebuild`'s build prints and does.
        struct Fake {
            selected: &'static str,
            version_ok: bool,
            list: String,
            settings: String,
            build_stdout: String,
            build_exit: i32,
            /// Shell run first in the build (to leave processes behind).
            build_prelude: String,
            /// `-list` fails when it is given a scheme (as for a project
            /// that has no scheme named like itself).
            list_rejects_scheme: bool,
            /// `-list` fails for any other reason.
            list_fails: bool,
            /// The fake `-list` and build write this file (as xcodebuild
            /// writes `Package.resolved`).
            writes: Option<PathBuf>,
            /// Whether the fake build writes it too (after `-list` did).
            writes_in_build: bool,
        }

        const LIST: &str =
            r#"{"project":{"name":"Demo","schemes":["Demo","FeatureA"],"targets":["Demo"]}}"#;
        const SETTINGS: &str = r#"[{"target":"Demo","buildSettings":{"SUPPORTED_PLATFORMS":"iphoneos iphonesimulator"}}]"#;

        impl Fake {
            fn ok(env: &Env) -> Fake {
                Fake {
                    selected: "/Applications/Xcode.app/Contents/Developer",
                    version_ok: true,
                    list: LIST.to_string(),
                    settings: SETTINGS.to_string(),
                    build_stdout: env.log(),
                    build_exit: 0,
                    build_prelude: String::new(),
                    list_rejects_scheme: false,
                    list_fails: false,
                    writes: None,
                    writes_in_build: true,
                }
            }

            /// Writes the fake tools into `dir`, answering a [`Build`].
            fn install(&self, env: &Env, dir: &Path) -> Build {
                mkdir(dir);
                let write = |name: &str, text: &str| {
                    let path = dir.join(name);
                    std::fs::write(&path, text).unwrap();
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                        .unwrap();
                    path
                };
                std::fs::write(dir.join("list.json"), &self.list).unwrap();
                std::fs::write(dir.join("settings.json"), &self.settings).unwrap();
                std::fs::write(dir.join("build.txt"), &self.build_stdout).unwrap();
                let xcode_select = write(
                    "xcode-select",
                    &format!("#!/bin/sh\necho '{}'\n", self.selected),
                );
                let version = if self.version_ok { "exit 0" } else { "exit 1" };
                let xcodebuild = write(
                    "xcodebuild",
                    &format!(
                        "#!/bin/sh\n\
                         D='{dir}'\n\
                         for a in \"$@\"; do printf '%s\\t' \"$a\"; done >> \"$D/calls.txt\"; echo >> \"$D/calls.txt\"\n\
                         case \"$1\" in\n\
                         -version) echo 'Xcode 27.0'; {version} ;;\n\
                         -list)\n\
                         {list_guard}\n\
                         {write}\n\
                         cat \"$D/list.json\" ;;\n\
                         -showBuildSettings) cat \"$D/settings.json\" ;;\n\
                         build-for-testing)\n\
                         pwd > \"$D/build-cwd.txt\"\n\
                         for a in \"$@\"; do echo \"$a\"; done > \"$D/build-args.txt\"\n\
                         {write_in_build}\n\
                         {prelude}\n\
                         cat \"$D/build.txt\"\n\
                         exit {exit} ;;\n\
                         esac\n",
                        dir = dir.display(),
                        prelude = self.build_prelude,
                        write_in_build = match (&self.writes, self.writes_in_build) {
                            (Some(file), true) => format!(
                                "mkdir -p '{}' && echo rewritten > '{}'",
                                file.parent().unwrap().display(),
                                file.display()
                            ),
                            _ => ":".to_string(),
                        },
                        write = match &self.writes {
                            Some(file) => format!(
                                "mkdir -p '{}' && echo rewritten > '{}'",
                                file.parent().unwrap().display(),
                                file.display()
                            ),
                            None => ":".to_string(),
                        },
                        exit = self.build_exit,
                        list_guard = if self.list_fails {
                            "echo \"xcodebuild: error: '/p/Demo.xcodeproj' does not exist.\" >&2; exit 66"
                        } else if self.list_rejects_scheme {
                            "case \"$*\" in *-scheme*) echo 'xcodebuild: error: The project named \"Demo\" does not contain a scheme named \"Demo\". The \"-list\" option can be used to find the names of the schemes in the project.' >&2; exit 65 ;; esac"
                        } else {
                            ":"
                        },
                    ),
                );
                let mut build = Build::new(
                    XcodeProject {
                        path: env.root.join("Demo.xcodeproj"),
                        kind: ProjectKind::Project,
                    },
                    env.root.clone(),
                    env.data.clone(),
                );
                build.tools = Tools {
                    xcode_select,
                    xcodebuild,
                };
                build
            }
        }

        fn fake_dir(env: &Env) -> PathBuf {
            env.root.parent().unwrap().join("fake")
        }

        #[tokio::test]
        async fn a_build_writes_the_database_and_answers_the_sourcekit_lsp_arguments() {
            let env = Env::new();
            let build = Fake::ok(&env).install(&env, &fake_dir(&env));
            let args = prepare(build).await.unwrap();
            assert_eq!(
                args,
                [
                    "--default-workspace-type",
                    "compilationDatabase",
                    "--compilation-db-search-path",
                    "../data/1"
                ]
            );
            let database: Vec<Entry> = serde_json::from_slice(
                &std::fs::read(env.data.join("compile_commands.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(database.len(), 4);
            // The build log is what the build printed.
            assert!(
                std::fs::read_to_string(env.data.join("build.log"))
                    .unwrap()
                    .contains("builtin-SwiftDriver")
            );
            // The command: the worktree is the working directory, and
            // DerivedData is the session's own.
            let cwd = std::fs::read_to_string(fake_dir(&env).join("build-cwd.txt")).unwrap();
            assert_eq!(serpiff_lsp::canonical_path(Path::new(cwd.trim())), env.root);
            let build_args =
                std::fs::read_to_string(fake_dir(&env).join("build-args.txt")).unwrap();
            let build_args: Vec<&str> = build_args.lines().collect();
            assert_eq!(
                build_args,
                [
                    "build-for-testing",
                    "-project",
                    &env.root.join("Demo.xcodeproj").to_string_lossy(),
                    "-scheme",
                    "Demo",
                    "-destination",
                    "generic/platform=iOS Simulator",
                    "-derivedDataPath",
                    &env.data.join("dd").to_string_lossy(),
                    &format!("ARCHS={}", host_architecture()),
                    "ONLY_ACTIVE_ARCH=YES",
                    "CODE_SIGNING_ALLOWED=NO",
                    "COMPILER_INDEX_STORE_ENABLE=YES",
                    "-skipPackagePluginValidation",
                    "-skipMacroValidation",
                ]
            );
        }

        #[tokio::test]
        async fn a_workspace_is_built_with_dash_workspace() {
            let env = Env::new();
            let mut build = Fake::ok(&env).install(&env, &fake_dir(&env));
            build.project = XcodeProject {
                path: env.root.join("Demo.xcworkspace"),
                kind: ProjectKind::Workspace,
            };
            prepare(build).await.unwrap();
            let build_args =
                std::fs::read_to_string(fake_dir(&env).join("build-args.txt")).unwrap();
            assert!(build_args.contains("-workspace\n"), "{build_args}");
        }

        #[test]
        fn command_line_tools_or_a_failing_xcodebuild_means_xcode_is_required() {
            let env = Env::new();
            let tools = |fake: Fake| fake.install(&env, &fake_dir(&env)).tools;
            assert_eq!(check_xcode(&tools(Fake::ok(&env))), Ok(()));

            let mut fake = Fake::ok(&env);
            fake.selected = "/Library/Developer/CommandLineTools";
            assert_eq!(
                check_xcode(&tools(fake)).unwrap_err(),
                XCODE_REQUIRED_REASON
            );

            let mut fake = Fake::ok(&env);
            fake.version_ok = false;
            assert_eq!(
                check_xcode(&tools(fake)).unwrap_err(),
                XCODE_REQUIRED_REASON
            );

            // No such tool at all.
            let mut missing = tools(Fake::ok(&env));
            missing.xcode_select = PathBuf::from("/nonexistent/xcode-select");
            assert_eq!(check_xcode(&missing).unwrap_err(), XCODE_REQUIRED_REASON);
        }

        /// The calls the fake `xcodebuild` got, as argument lists.
        fn calls(env: &Env) -> Vec<Vec<String>> {
            std::fs::read_to_string(fake_dir(env).join("calls.txt"))
                .unwrap()
                .lines()
                .map(|l| {
                    l.split('\t')
                        .filter(|a| !a.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .collect()
        }

        #[tokio::test]
        async fn every_xcodebuild_gets_the_sessions_derived_data() {
            let env = Env::new();
            let build = Fake::ok(&env).install(&env, &fake_dir(&env));
            prepare(build).await.unwrap();
            let dd = env.data.join("dd").to_string_lossy().into_owned();
            let calls = calls(&env);
            let has_dd = |call: &Vec<String>| {
                call.windows(2)
                    .any(|w| w[0] == "-derivedDataPath" && w[1] == dd)
            };
            let listing = calls.iter().find(|c| c[0] == "-list").unwrap();
            assert!(has_dd(listing), "{listing:?}");
            // -list wants a scheme with it: the one named like the project.
            assert!(listing.windows(2).any(|w| w == ["-scheme", "Demo"]));
            let settings = calls.iter().find(|c| c[0] == "-showBuildSettings").unwrap();
            assert!(has_dd(settings), "{settings:?}");
            let build = calls.iter().find(|c| c[0] == "build-for-testing").unwrap();
            assert!(has_dd(build));
        }

        #[tokio::test]
        async fn any_other_list_failure_is_the_reason_and_is_not_retried_plain() {
            let env = Env::new();
            let mut fake = Fake::ok(&env);
            fake.list_fails = true;
            let build = fake.install(&env, &fake_dir(&env));
            assert_eq!(
                prepare(build).await.unwrap_err(),
                "xcodebuild failed: xcodebuild: error: '/p/Demo.xcodeproj' does not exist."
            );
            let listings = calls(&env).into_iter().filter(|c| c[0] == "-list").count();
            assert_eq!(listings, 1);
        }

        #[tokio::test]
        async fn a_project_without_a_scheme_of_its_name_is_listed_the_plain_way() {
            let env = Env::new();
            let mut fake = Fake::ok(&env);
            fake.list_rejects_scheme = true;
            let build = fake.install(&env, &fake_dir(&env));
            prepare(build).await.unwrap();
            let listings: Vec<_> = calls(&env)
                .into_iter()
                .filter(|c| c[0] == "-list")
                .collect();
            assert_eq!(listings.len(), 2, "{listings:?}");
            assert!(listings[0].contains(&"-scheme".to_string()));
            assert!(!listings[1].contains(&"-scheme".to_string()));
        }

        #[tokio::test]
        async fn a_project_without_schemes_or_with_unsupported_platforms_fails_before_building() {
            let env = Env::new();
            let mut fake = Fake::ok(&env);
            fake.list = r#"{"project":{"name":"Demo"}}"#.to_string();
            let build = fake.install(&env, &fake_dir(&env));
            assert_eq!(prepare(build).await.unwrap_err(), "no scheme in Demo");

            let mut fake = Fake::ok(&env);
            fake.settings =
                r#"[{"target":"Watch","buildSettings":{"SUPPORTED_PLATFORMS":"watchos watchsimulator"}}]"#
                    .to_string();
            let build = fake.install(&env, &fake_dir(&env));
            assert_eq!(
                prepare(build).await.unwrap_err(),
                "unsupported platform: watchos watchsimulator"
            );
            assert!(!fake_dir(&env).join("build-args.txt").exists());
        }

        #[tokio::test]
        async fn a_build_with_no_swift_command_fails_with_its_first_error_or_its_exit_code() {
            let env = Env::new();
            let mut fake = Fake::ok(&env);
            fake.build_stdout = "note: hi\nxcodebuild: error: Unable to open base configuration reference file\n/p/a.swift:1:1: error: later\n".to_string();
            fake.build_exit = 65;
            let build = fake.install(&env, &fake_dir(&env));
            assert_eq!(
                prepare(build).await.unwrap_err(),
                "xcodebuild failed: xcodebuild: error: Unable to open base configuration reference file"
            );

            let mut fake = Fake::ok(&env);
            fake.build_stdout = "nothing useful\n".to_string();
            fake.build_exit = 65;
            let build = fake.install(&env, &fake_dir(&env));
            assert_eq!(
                prepare(build).await.unwrap_err(),
                "xcodebuild failed: exit code 65"
            );
            assert!(!env.data.join("compile_commands.json").exists());
        }

        #[tokio::test]
        async fn a_failed_build_with_swift_commands_still_answers() {
            let env = Env::new();
            let mut fake = Fake::ok(&env);
            fake.build_exit = 65;
            fake.build_stdout
                .push_str("\n/p/Helper.swift:2:23: error: cannot find 'x' in scope\n");
            let build = fake.install(&env, &fake_dir(&env));
            assert!(prepare(build).await.is_ok());
        }

        #[tokio::test]
        async fn a_build_that_logs_nothing_new_keeps_what_the_earlier_ones_knew() {
            let env = Env::new();
            let build = Fake::ok(&env).install(&env, &fake_dir(&env));
            prepare(build).await.unwrap();

            // Up to date: nothing is compiled, so nothing is logged.
            let mut fake = Fake::ok(&env);
            fake.build_stdout = "** TEST BUILD SUCCEEDED **\n".to_string();
            let build = fake.install(&env, &fake_dir(&env));
            prepare(build).await.unwrap();
            let database: Vec<Entry> = serde_json::from_slice(
                &std::fs::read(env.data.join("compile_commands.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(database.len(), 4);

            // One file gone: its entry goes with it.
            std::fs::remove_file(env.root.join("App/Helper.swift")).unwrap();
            let build = fake.install(&env, &fake_dir(&env));
            prepare(build).await.unwrap();
            let database: Vec<Entry> = serde_json::from_slice(
                &std::fs::read(env.data.join("compile_commands.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(database.len(), 3);
        }

        #[tokio::test]
        async fn the_log_of_a_build_that_was_cut_short_is_not_lost() {
            let env = Env::new();
            // The earlier build logged the modules and was stopped before it
            // wrote the database; the next one is up to date.
            mkdir(&env.data);
            std::fs::write(env.data.join("build.log"), env.log()).unwrap();
            let mut fake = Fake::ok(&env);
            fake.build_stdout = "** TEST BUILD SUCCEEDED **\n".to_string();
            let build = fake.install(&env, &fake_dir(&env));
            prepare(build).await.unwrap();
            let database: Vec<Entry> = serde_json::from_slice(
                &std::fs::read(env.data.join("compile_commands.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(database.len(), 4);
        }

        #[tokio::test]
        async fn two_builds_cut_short_in_a_row_keep_the_first_ones_modules() {
            let env = Env::new();
            // The first build logged the modules and was stopped before it
            // wrote the database.
            mkdir(&env.data);
            std::fs::write(env.data.join("build.log"), env.log()).unwrap();
            // The second is cut short too (and truncated the log)...
            let mut build = hanging_build(&env);
            build.timeout = Duration::from_secs(2);
            assert_eq!(prepare(build).await.unwrap_err(), TIMED_OUT_REASON);
            let database = |env: &Env| -> Vec<Entry> {
                serde_json::from_slice(
                    &std::fs::read(env.data.join("compile_commands.json")).unwrap(),
                )
                .unwrap()
            };
            // ... but what it knew was written before it began.
            assert_eq!(database(&env).len(), 4);
            // The third finds nothing new in an up to date build.
            let mut fake = Fake::ok(&env);
            fake.build_stdout = "** TEST BUILD SUCCEEDED **\n".to_string();
            prepare(fake.install(&env, &fake_dir(&env))).await.unwrap();
            assert_eq!(database(&env).len(), 4);
        }

        #[tokio::test]
        async fn a_build_that_finishes_by_itself_does_not_get_its_group_killed() {
            let env = Env::new();
            let dir = fake_dir(&env);
            let mut fake = Fake::ok(&env);
            fake.build_prelude = format!("sleep 300 &\necho $! > '{}/leftover.pid'", dir.display());
            prepare(fake.install(&env, &dir)).await.unwrap();
            let pid = read_pid(&dir.join("leftover.pid")).await;
            let still_alive = alive(pid);
            let _ = std::process::Command::new("kill")
                .arg("-9")
                .arg(pid.to_string())
                .status();
            assert!(
                still_alive,
                "the build's group was killed after it finished"
            );
        }

        #[tokio::test]
        async fn a_running_build_is_in_the_orphan_ledger_until_it_ends() {
            let env = Env::new();
            let ledger_dir = env.root.parent().unwrap().join("ledger");
            let ledger =
                Arc::new(serpiff_lsp::orphans::OrphanLedger::new(ledger_dir.clone()).unwrap());
            let mut build = hanging_build(&env);
            build.ledger = Some(Arc::clone(&ledger));
            let task = tokio::spawn(prepare(build));
            let dir = fake_dir(&env);
            let own = read_pid(&dir.join("own-group.pid")).await;
            // The descendants are noted every second: the child in a group of
            // its own is in the file a serpiff cut short would leave.
            let mut listed = false;
            for _ in 0..200 {
                let text = std::fs::read_dir(&ledger_dir)
                    .into_iter()
                    .flatten()
                    .flatten()
                    .filter_map(|e| std::fs::read_to_string(e.path()).ok())
                    .collect::<String>();
                if text.contains(&format!("\"pid\":{own},")) {
                    listed = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(listed, "the child was never noted in the ledger");
            task.abort();
            let _ = task.await;
            assert_dies(own, "the child in a group of its own").await;
            // Stopped for good: the ledger has nothing left of it.
            let left: Vec<_> = std::fs::read_dir(&ledger_dir)
                .into_iter()
                .flatten()
                .flatten()
                .collect();
            assert!(left.is_empty(), "{left:?}");
        }

        fn resolved_file(env: &Env) -> PathBuf {
            package_resolved_path(&XcodeProject {
                path: env.root.join("Demo.xcodeproj"),
                kind: ProjectKind::Project,
            })
        }

        #[tokio::test]
        async fn a_package_resolved_the_build_created_is_removed_and_an_old_one_is_kept() {
            let env = Env::new();
            let file = resolved_file(&env);
            let mut fake = Fake::ok(&env);
            fake.writes = Some(file.clone());
            prepare(fake.install(&env, &fake_dir(&env))).await.unwrap();
            assert!(calls(&env).iter().any(|c| c[0] == "-list"));
            assert!(!file.exists(), "a file the build made was left behind");

            // One that was there stays as it was, whatever the build made of it.
            mkdir(file.parent().unwrap());
            std::fs::write(&file, "original").unwrap();
            let mut fake = Fake::ok(&env);
            fake.writes = Some(file.clone());
            prepare(fake.install(&env, &fake_dir(&env))).await.unwrap();
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "original");
            // And an untouched one is untouched.
            std::fs::write(&file, "original").unwrap();
            prepare(Fake::ok(&env).install(&env, &fake_dir(&env)))
                .await
                .unwrap();
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "original");
        }

        #[tokio::test]
        async fn a_failed_or_cut_short_build_removes_the_package_resolved_it_made_too() {
            let env = Env::new();
            let file = resolved_file(&env);
            // Fails: no scheme.
            let mut fake = Fake::ok(&env);
            fake.writes = Some(file.clone());
            fake.list = r#"{"project":{"name":"Demo"}}"#.to_string();
            assert!(prepare(fake.install(&env, &fake_dir(&env))).await.is_err());
            assert!(!file.exists());
            // Timed out in the build.
            let mut build = hanging_build_writing(&env, &file);
            build.timeout = Duration::from_secs(2);
            assert_eq!(prepare(build).await.unwrap_err(), TIMED_OUT_REASON);
            assert!(!file.exists());
            // Dropped in the build.
            let build = hanging_build_writing(&env, &file);
            // (the pid file of the run before is still there)
            std::fs::remove_file(fake_dir(&env).join("same-group.pid")).unwrap();
            let task = tokio::spawn(prepare(build));
            let pid = read_pid(&fake_dir(&env).join("same-group.pid")).await;
            assert!(file.exists(), "the build had not written it yet");
            task.abort();
            let _ = task.await;
            assert_dies(pid, "the build's child").await;
            assert!(!file.exists());
        }

        /// Runs a hanging build (it has written `file` by then), lets `meanwhile`
        /// change the worktree, then drops the preparation.
        async fn drop_a_build_after(env: &Env, file: &Path, meanwhile: impl FnOnce()) {
            let build = hanging_build_writing(env, file);
            let _ = std::fs::remove_file(fake_dir(env).join("same-group.pid"));
            let task = tokio::spawn(prepare(build));
            let pid = read_pid(&fake_dir(env).join("same-group.pid")).await;
            meanwhile();
            task.abort();
            let _ = task.await;
            assert_dies(pid, "the build's child").await;
        }

        #[tokio::test]
        async fn a_package_resolved_put_there_meanwhile_is_not_removed() {
            let env = Env::new();
            let file = resolved_file(&env);
            // The reader (or a checkout) replaces the file the build made with
            // another file of the same name.
            drop_a_build_after(&env, &file, || {
                std::fs::remove_file(&file).unwrap();
                std::fs::write(&file, "the reader's own").unwrap();
            })
            .await;
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "the reader's own");
        }

        #[tokio::test]
        async fn a_tracked_package_resolved_is_not_removed() {
            let env = Env::new();
            let file = resolved_file(&env);
            // Becomes tracked while the build runs (a head update's checkout).
            drop_a_build_after(&env, &file, || {
                assert!(
                    std::process::Command::new("git")
                        .args(["add", "-f", "--"])
                        .arg(&file)
                        .current_dir(&env.root)
                        .status()
                        .unwrap()
                        .success()
                );
            })
            .await;
            assert!(file.exists(), "a tracked file was removed");
        }

        #[tokio::test]
        async fn a_committed_package_resolved_a_build_rewrote_is_put_back_however_it_ends() {
            let env = Env::new();
            let file = resolved_file(&env);
            mkdir(file.parent().unwrap());
            std::fs::write(&file, "committed\n").unwrap();
            // Failed (no scheme) after `-list` rewrote it.
            let mut fake = Fake::ok(&env);
            fake.writes = Some(file.clone());
            fake.list = r#"{"project":{"name":"Demo"}}"#.to_string();
            assert!(prepare(fake.install(&env, &fake_dir(&env))).await.is_err());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "committed\n");
            // Timed out in the build.
            let mut build = hanging_build_writing(&env, &file);
            build.timeout = Duration::from_secs(2);
            assert_eq!(prepare(build).await.unwrap_err(), TIMED_OUT_REASON);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "committed\n");
            // Dropped in the build.
            drop_a_build_after(&env, &file, || {}).await;
            assert_eq!(std::fs::read_to_string(&file).unwrap(), "committed\n");
        }

        #[tokio::test]
        async fn a_committed_package_resolved_replaced_meanwhile_is_not_touched() {
            let env = Env::new();
            let file = resolved_file(&env);
            mkdir(file.parent().unwrap());
            std::fs::write(&file, "committed\n").unwrap();
            // A head update's checkout puts the next commit's file there.
            drop_a_build_after(&env, &file, || {
                std::fs::remove_file(&file).unwrap();
                std::fs::write(&file, "the next commit's\n").unwrap();
            })
            .await;
            assert_eq!(
                std::fs::read_to_string(&file).unwrap(),
                "the next commit's\n"
            );
        }

        #[tokio::test]
        async fn a_file_a_head_update_brought_is_not_taken_for_the_builds() {
            for existed in [true, false] {
                let env = Env::new();
                let file = resolved_file(&env);
                let dir = fake_dir(&env);
                if existed {
                    mkdir(file.parent().unwrap());
                    std::fs::write(&file, "committed\n").unwrap();
                }
                // The build rewrites the file, then waits for the test.
                let mut fake = Fake::ok(&env);
                fake.writes = Some(file.clone());
                fake.build_prelude = format!(
                    "while [ ! -e '{dir}/release' ]; do sleep 0.1; done",
                    dir = dir.display()
                );
                let build = fake.install(&env, &dir);
                let _ = std::fs::remove_file(dir.join("release"));
                let task = tokio::spawn(prepare(build));
                while !dir.join("build-args.txt").exists() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                // A checkout moves HEAD and brings the next commit's file.
                git_commit(&env.root);
                mkdir(file.parent().unwrap());
                let _ = std::fs::remove_file(&file);
                std::fs::write(&file, "the next commit's\n").unwrap();
                // The build finishes after that: its record sees this file.
                std::fs::write(dir.join("release"), "").unwrap();
                task.await.unwrap().unwrap();
                assert_eq!(
                    std::fs::read_to_string(&file).unwrap(),
                    "the next commit's\n",
                    "existed = {existed}"
                );
            }
        }

        /// Whether the process `pid` is alive (and not a zombie).
        fn alive(pid: i32) -> bool {
            let output = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            let stat = String::from_utf8_lossy(&output.stdout);
            !stat.trim().is_empty() && !stat.trim().starts_with('Z')
        }

        async fn read_pid(path: &Path) -> i32 {
            for _ in 0..200 {
                if let Ok(text) = std::fs::read_to_string(path)
                    && let Ok(pid) = text.trim().parse()
                {
                    return pid;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("{path:?} never appeared");
        }

        /// A build that leaves a `sleep` in its own group and one in the
        /// build's group, then hangs.
        fn hanging_build(env: &Env) -> Build {
            let dir = fake_dir(env);
            let mut fake = Fake::ok(env);
            fake.build_prelude = format!(
                "sleep 300 &\necho $! > '{dir}/same-group.pid'\n\
                 perl -e 'setpgrp(0,0); exec \"sleep\", \"301\"' &\necho $! > '{dir}/own-group.pid'\n\
                 sleep 302",
                dir = dir.display()
            );
            fake.install(env, &dir)
        }

        fn hanging_build_writing(env: &Env, file: &Path) -> Build {
            let dir = fake_dir(env);
            let mut fake = Fake::ok(env);
            fake.writes = Some(file.to_path_buf());
            // Written by `-list` only: a file the build rewrites after the last
            // record is the documented cost of a cut-short run (see the guard).
            fake.writes_in_build = false;
            fake.build_prelude = format!(
                "sleep 300 &\necho $! > '{dir}/same-group.pid'\nsleep 302",
                dir = dir.display()
            );
            fake.install(env, &dir)
        }

        async fn assert_dies(pid: i32, what: &str) {
            for _ in 0..100 {
                if !alive(pid) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            // Don't leave it behind either way.
            unsafe { libc_kill(pid) };
            panic!("{what} (pid {pid}) is still running");
        }

        unsafe fn libc_kill(pid: i32) {
            let _ = std::process::Command::new("kill")
                .arg("-9")
                .arg(pid.to_string())
                .status();
        }

        #[tokio::test]
        async fn the_time_limit_kills_the_build_and_everything_it_started() {
            let env = Env::new();
            let mut build = hanging_build(&env);
            build.timeout = Duration::from_secs(2);
            let started = std::time::Instant::now();
            assert_eq!(prepare(build).await.unwrap_err(), TIMED_OUT_REASON);
            assert!(started.elapsed() < Duration::from_secs(10));
            let dir = fake_dir(&env);
            assert_dies(
                read_pid(&dir.join("same-group.pid")).await,
                "the build's child",
            )
            .await;
            assert_dies(
                read_pid(&dir.join("own-group.pid")).await,
                "the child in a group of its own",
            )
            .await;
        }

        #[tokio::test]
        async fn dropping_the_preparation_kills_the_build_and_everything_it_started() {
            let env = Env::new();
            let build = hanging_build(&env);
            let task = tokio::spawn(prepare(build));
            let dir = fake_dir(&env);
            // Both children are running (the pid files are written after the
            // children start).
            let same = read_pid(&dir.join("same-group.pid")).await;
            let own = read_pid(&dir.join("own-group.pid")).await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(alive(same) && alive(own));
            task.abort();
            let _ = task.await;
            assert_dies(same, "the build's child").await;
            assert_dies(own, "the child in a group of its own").await;
        }
    }
}
