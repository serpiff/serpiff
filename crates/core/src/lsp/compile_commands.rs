//! Finding and preparing the `compile_commands.json` clangd needs
//! (docs/design.md §8 "C++" → "起動の設定", Issue #334).
//!
//! clangd cannot resolve a project's `#include`s without a compilation
//! database, and serpiff never generates one (every generator runs the
//! project's own code, §8 "信頼"). [`prepare`] finds the one the project
//! already has and copies it to the per-session directory `--compile-commands-dir`
//! names, so clangd's own index (`.cache/clangd/index` next to the file) never
//! lands in the worktree.

use std::path::{Component, Path, PathBuf};

use serde_json::Value;

use super::search_subdirs;

/// The `LspState::Failed` reason when no `compile_commands.json` exists. The
/// web matches this exact text (`lib/headerNotices.ts`) to show how to make
/// one, so it is part of the API.
pub const NOT_FOUND_REASON: &str = "compile_commands.json not found";

/// How many directory levels below the searched root [`find`] looks in
/// (after the root itself and `build/`).
const SEARCH_DEPTH: usize = 2;

const FILE_NAME: &str = "compile_commands.json";

/// Directory names the search never descends into (hidden directories too).
fn is_excluded_search_dir(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules"
}

/// Where a project keeps its `compile_commands.json` (rule cc-a): directly
/// under `root`, else under `root/build`, else in a directory up to
/// [`SEARCH_DEPTH`] levels below `root` (breadth first, by name within a
/// level, skipping [`is_excluded_search_dir`]). A file that is a symbolic link
/// (the usual link to `build/`) counts if its target is a file; a directory
/// link is never descended into. Returns the file's path.
fn find(root: &Path) -> Option<PathBuf> {
    let direct = root.join(FILE_NAME);
    if direct.is_file() {
        return Some(direct);
    }
    let build = root.join("build").join(FILE_NAME);
    if build.is_file() {
        return Some(build);
    }
    let mut level = vec![root.to_path_buf()];
    for _ in 0..SEARCH_DEPTH {
        let mut next = Vec::new();
        for dir in &level {
            next.extend(search_subdirs(dir, is_excluded_search_dir));
        }
        for dir in &next {
            let candidate = dir.join(FILE_NAME);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        level = next;
    }
    None
}

/// Finds a `compile_commands.json` for the worktree `root` (rule cc-a), else —
/// for a managed worktree, whose `origin` is the original repository (rule
/// cc-b) — in `origin`, and writes the copy clangd will read to
/// `<dest_dir>/compile_commands.json`.
///
/// A copy taken from `origin` has the original repository's path prefix
/// replaced by `root` in `directory` / `file` / `output` / `command` /
/// `arguments` ([`rewrite_origin_paths`]), except for paths under the build
/// directory: the directory the file really is in (a symbolic link is
/// followed), where configure-generated headers exist only. When that
/// directory is the original repository itself (Bear writes its database
/// there) or contains it, there is no build directory to keep. A relative
/// `file` is made absolute against its `directory` first (Meson writes
/// `../src/a.c`). Paths are compared as canonical strings, at a
/// path-separator boundary.
///
/// On success, the file to `didOpen` right after `initialized`
/// ([`first_translation_unit`]): clangd starts its background index only once
/// a file is open, and the readiness depends on that index.
///
/// `Err` is the reason the server must not start: [`NOT_FOUND_REASON`] when
/// there is none, else a description of what could not be read or written.
/// Synchronous (plain `std::fs`; the caller runs it on a blocking thread).
pub fn prepare(
    root: &Path,
    origin: Option<&Path>,
    dest_dir: &Path,
) -> Result<Option<PathBuf>, String> {
    let (found, rewrite_from) = match find(root) {
        Some(found) => (found, None),
        None => {
            let origin = origin.ok_or_else(|| NOT_FOUND_REASON.to_string())?;
            let found = find(origin).ok_or_else(|| NOT_FOUND_REASON.to_string())?;
            (found, Some(origin))
        }
    };
    let bytes = std::fs::read(&found).map_err(|e| format!("could not read {found:?}: {e}"))?;
    let bytes = match rewrite_from {
        None => bytes,
        Some(origin) => {
            let canonical_origin = serpiff_lsp::canonical_path(origin);
            let build_dir = build_directory(&found, &canonical_origin);
            rewrite_origin_paths(
                &bytes,
                origin,
                &canonical_origin,
                &serpiff_lsp::canonical_path(root),
                build_dir.as_deref(),
            )
            .map_err(|e| format!("could not read {found:?}: {e}"))?
        }
    };
    std::fs::create_dir_all(dest_dir).map_err(|e| format!("could not create {dest_dir:?}: {e}"))?;
    let dest = dest_dir.join(FILE_NAME);
    // Written through a temporary file so a clangd that is reading the old
    // copy never sees a half-written one.
    let tmp = dest_dir.join(format!("{FILE_NAME}.tmp"));
    std::fs::write(&tmp, &bytes).map_err(|e| format!("could not write {tmp:?}: {e}"))?;
    std::fs::rename(&tmp, &dest).map_err(|e| format!("could not write {dest:?}: {e}"))?;
    Ok(first_translation_unit(&bytes, root))
}

/// The directory whose paths a cc-b copy must keep pointing at the original
/// repository: where `found` really is (symbolic links followed), unless that
/// is the repository itself or one of its ancestors -- then everything of the
/// repository would be kept, and nothing rewritten.
fn build_directory(found: &Path, canonical_origin: &Path) -> Option<PathBuf> {
    let dir = serpiff_lsp::canonical_path(found).parent()?.to_path_buf();
    (!canonical_origin.starts_with(&dir)).then_some(dir)
}

/// `path` with `.` and `..` components resolved lexically (no file system
/// access: the build directory a `..` goes through may be a link or absent).
fn normalize_lexically(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(component);
                }
            }
            other => out.push(other),
        }
    }
    out
}

/// The first source file of the compilation database `bytes` that exists:
/// one inside `root` if there is one, else the first that exists at all.
/// `file` is resolved against the entry's `directory` when it is relative.
/// `None` for a database that is not a JSON array or lists no existing file
/// (nothing to index, and the readiness escape hatch applies).
fn first_translation_unit(bytes: &[u8], root: &Path) -> Option<PathBuf> {
    let entries: Value = serde_json::from_slice(bytes).ok()?;
    let canonical_root = serpiff_lsp::canonical_path(root);
    let mut elsewhere = None;
    for entry in entries.as_array()? {
        let Some(file) = entry.get("file").and_then(Value::as_str) else {
            continue;
        };
        let mut path = PathBuf::from(file);
        if path.is_relative()
            && let Some(directory) = entry.get("directory").and_then(Value::as_str)
        {
            path = Path::new(directory).join(path);
        }
        let path = serpiff_lsp::canonical_path(&path);
        if !path.is_file() {
            continue;
        }
        if path.starts_with(&canonical_root) {
            return Some(path);
        }
        elsewhere.get_or_insert(path);
    }
    elsewhere
}

/// `bytes` (a `compile_commands.json`) with the original repository's path
/// replaced by `to` in every path-bearing string ([`rewrite_text`]), skipping
/// `keep` (the build directory). The repository is matched by its canonical
/// path (`canonical_origin`) and by the form it was given in (`origin`: a
/// database may spell it through a link, `/tmp` for `/private/tmp`), in one
/// pass, so nothing that was replaced is looked at again (the worktree may be
/// inside the repository). A relative `file` is first made absolute against
/// `directory`. Fields other than `directory` / `file` / `output` /
/// `command` / `arguments` are left alone.
///
/// Relative paths in `command` / `arguments` resolve against `directory`,
/// which stays the original build directory, so two kinds are made absolute
/// ([`Rewriter::fix_tokens`]): the value of `-I` / `-isystem` / `-iquote` when
/// it names something in the repository outside the build directory (Meson's
/// `-I../include`; `-Isrc` and `-I.` are the build directory's own and stay),
/// and the input file (`-c ../src/a.cpp`), so it agrees with `file`.
fn rewrite_origin_paths(
    bytes: &[u8],
    origin: &Path,
    canonical_origin: &Path,
    to: &Path,
    keep: Option<&Path>,
) -> Result<Vec<u8>, String> {
    let mut entries: Value = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    let (Some(canonical_from), Some(to_str)) = (canonical_origin.to_str(), to.to_str()) else {
        return Err("the path is not valid UTF-8".to_string());
    };
    let mut froms = vec![canonical_from];
    if let Some(raw) = origin.to_str()
        && raw != canonical_from
    {
        froms.push(raw);
    }
    // Longest first: the first form that matches at a position wins.
    froms.sort_by_key(|from| std::cmp::Reverse(from.len()));
    // The build directory in each spelling of the repository.
    let keep_rest = keep
        .and_then(|keep| keep.strip_prefix(canonical_origin).ok())
        .map(Path::to_path_buf);
    let keep_paths: Vec<PathBuf> = match (&keep_rest, keep) {
        (Some(rest), _) => [canonical_origin, origin]
            .iter()
            .map(|origin| origin.join(rest))
            .collect(),
        (None, Some(keep)) => vec![keep.to_path_buf()],
        (None, None) => Vec::new(),
    };
    let keep_strings: Vec<String> = keep_paths
        .iter()
        .filter_map(|path| path.to_str().map(str::to_string))
        .collect();
    let keeps: Vec<&str> = keep_strings.iter().map(String::as_str).collect();
    let Some(list) = entries.as_array_mut() else {
        return Err("expected a JSON array".to_string());
    };
    for entry in list {
        let Some(object) = entry.as_object_mut() else {
            continue;
        };
        let directory = object
            .get("directory")
            .and_then(Value::as_str)
            .map(PathBuf::from);
        // The input file as the database means it, absolute.
        let file_original = match (object.get("file").and_then(Value::as_str), &directory) {
            (Some(file), Some(directory)) if Path::new(file).is_relative() => {
                Some(normalize_lexically(&directory.join(file)))
            }
            (Some(file), _) => Some(normalize_lexically(Path::new(file))),
            _ => None,
        };
        let mut rewriter = Rewriter {
            froms: &froms,
            to_str,
            to,
            keeps: &keeps,
            keep_paths: &keep_paths,
            origins: [canonical_origin, origin],
            directory: directory.as_deref(),
            file_original: file_original.as_deref(),
            file_new: None,
        };
        rewriter.file_new = file_original
            .as_ref()
            .and_then(|file| file.to_str())
            .map(|file| rewriter.text(file));
        if let Some(Value::String(file)) = object.get_mut("file")
            && let Some(new) = &rewriter.file_new
        {
            *file = new.clone();
        }
        for key in ["directory", "output"] {
            if let Some(Value::String(text)) = object.get_mut(key) {
                *text = rewriter.text(text);
            }
        }
        if let Some(Value::String(command)) = object.get_mut("command") {
            let mut tokens: Vec<String> = command.split(' ').map(|t| rewriter.text(t)).collect();
            rewriter.fix_tokens(&mut tokens);
            *command = tokens.join(" ");
        }
        if let Some(Value::Array(arguments)) = object.get_mut("arguments") {
            let mut tokens: Vec<String> = arguments
                .iter()
                .map(|a| a.as_str().map(|a| rewriter.text(a)).unwrap_or_default())
                .collect();
            rewriter.fix_tokens(&mut tokens);
            for (argument, token) in arguments.iter_mut().zip(tokens) {
                if argument.is_string() {
                    *argument = Value::String(token);
                }
            }
        }
    }
    serde_json::to_vec_pretty(&entries).map_err(|e| e.to_string())
}

/// The options whose value is an include directory, longest first.
const INCLUDE_OPTIONS: [&str; 3] = ["-isystem", "-iquote", "-I"];

/// What [`rewrite_origin_paths`] needs to rewrite one database entry.
struct Rewriter<'a> {
    /// The spellings of the original repository, longest first.
    froms: &'a [&'a str],
    to_str: &'a str,
    to: &'a Path,
    /// The build directory in each spelling, as text and as paths.
    keeps: &'a [&'a str],
    keep_paths: &'a [PathBuf],
    /// The original repository: canonical, then as given.
    origins: [&'a Path; 2],
    /// The entry's `directory`, as in the original database.
    directory: Option<&'a Path>,
    /// The entry's `file`, absolute, as in the original database.
    file_original: Option<&'a Path>,
    /// The same, rewritten.
    file_new: Option<String>,
}

impl Rewriter<'_> {
    /// [`rewrite_text`] with this entry's repository and build directory.
    fn text(&self, text: &str) -> String {
        rewrite_text(text, self.froms, self.to_str, self.keeps)
    }

    /// `value` (a relative path from a command line, resolved against the
    /// original `directory`) made absolute under the worktree when it is in
    /// the repository and outside the build directory.
    fn relative_include(&self, value: &str) -> Option<String> {
        let path = Path::new(value);
        if value.is_empty() || !path.is_relative() || value.starts_with(['"', '\'']) {
            return None;
        }
        let resolved = normalize_lexically(&self.directory?.join(path));
        if self
            .keep_paths
            .iter()
            .any(|keep| path_under(&resolved, keep).is_some())
        {
            return None;
        }
        self.origins.iter().find_map(|origin| {
            let rest = path_under(&resolved, origin)?;
            Some(self.to.join(rest).to_string_lossy().into_owned())
        })
    }

    /// `token`, a relative path naming this entry's input file, as `file`.
    fn relative_input(&self, token: &str) -> Option<String> {
        let path = Path::new(token);
        if token.is_empty() || !path.is_relative() || token.starts_with(['-', '"', '\'']) {
            return None;
        }
        let resolved = normalize_lexically(&self.directory?.join(path));
        (Some(resolved.as_path()) == self.file_original).then(|| self.file_new.clone())?
    }

    /// The relative include directories and the relative input file of a
    /// command line split into words (already run through [`Rewriter::text`]).
    fn fix_tokens(&self, tokens: &mut [String]) {
        let mut value_next = false;
        for token in tokens {
            if value_next {
                value_next = false;
                if let Some(new) = self.relative_include(token) {
                    *token = new;
                }
            } else if INCLUDE_OPTIONS.contains(&token.as_str()) {
                value_next = true;
            } else if let Some(option) = INCLUDE_OPTIONS.iter().find(|o| token.starts_with(**o)) {
                if let Some(new) = self.relative_include(&token[option.len()..]) {
                    *token = format!("{option}{new}");
                }
            } else if let Some(new) = self.relative_input(token) {
                *token = new;
            }
        }
    }
}

/// Whether `c` can continue a path component, i.e. `/repo` must not match the
/// start of `/repo2` or `/repo-old`.
fn continues_component(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '+' | '~')
}

/// How many bytes of `text` are the path `prefix`, when `text` starts with it. On Windows
/// a path is spelled either way and without regard to the case of a letter, so `/` equals `\`
/// and ASCII letters compare ignoring case (`c:/x/Repo` is `C:\x\repo`); elsewhere the text
/// is compared as it is. The length is `prefix.len()` either way: the equal bytes are one wide.
fn path_prefix_len(text: &str, prefix: &str) -> Option<usize> {
    if !cfg!(windows) {
        return text.starts_with(prefix).then_some(prefix.len());
    }
    let head = text.as_bytes().get(..prefix.len())?;
    let same = head.iter().zip(prefix.as_bytes()).all(|(a, b)| {
        let fold = |c: u8| {
            if c == b'\\' {
                b'/'
            } else {
                c.to_ascii_lowercase()
            }
        };
        fold(*a) == fold(*b)
    });
    (same && text.is_char_boundary(prefix.len())).then_some(prefix.len())
}

/// What follows `base` in `path` when `path` is `base` or under it. On Windows the letters
/// are compared without regard to case, like [`path_prefix_len`] does for text; elsewhere
/// this is `Path::strip_prefix`.
fn path_under(path: &Path, base: &Path) -> Option<PathBuf> {
    if !cfg!(windows) {
        return path.strip_prefix(base).ok().map(Path::to_path_buf);
    }
    let mut rest = path.components();
    for want in base.components() {
        let got = rest.next()?;
        let (got, want) = (
            got.as_os_str().to_string_lossy(),
            want.as_os_str().to_string_lossy(),
        );
        if !got.eq_ignore_ascii_case(&want) {
            return None;
        }
    }
    Some(rest.as_path().to_path_buf())
}

/// Whether `text` starts with the absolute path `prefix` and the path ends
/// there (end of text, or a character that cannot continue a component).
fn starts_with_path(text: &str, prefix: &str) -> bool {
    path_prefix_len(text, prefix)
        .is_some_and(|n| !text[n..].chars().next().is_some_and(continues_component))
}

/// `text` spelled like `matched`, the text it stands for: a database that writes `C:/x/repo` gets
/// `C:/x/wt`, not a mix. Only Windows has two spellings.
fn respell(text: &str, matched: &str) -> String {
    if cfg!(windows) && matched.contains('/') && !matched.contains('\\') {
        text.replace('\\', "/")
    } else {
        text.to_string()
    }
}

/// Whether an absolute path can start right after `before`: at the start of
/// the text, after a separator, quote, `=` or `,`, or after an attached option
/// (`-I`, `-isystem`, `-idirafter`, `-o`: a dash, letters, at the start of a
/// word or of a quoted word). Not in the middle of a longer path.
fn starts_a_path(before: &str) -> bool {
    let Some(last) = before.chars().next_back() else {
        return true;
    };
    if !continues_component(last) && last != '/' && !(cfg!(windows) && last == '\\') {
        return true;
    }
    let letters = before.trim_end_matches(|c: char| c.is_ascii_alphanumeric());
    let option = &before[letters.len()..];
    let Some(dash) = letters.strip_suffix('-') else {
        return false;
    };
    // `-I/repo`, `-idirafter/repo`, `"-I/repo/a b"`, `'-I/repo'`: the option
    // starts a word (or a quoted word).
    !option.is_empty()
        && dash
            .chars()
            .next_back()
            .is_none_or(|c| c.is_whitespace() || c == '"' || c == '\'')
}

/// `text` with each occurrence of one of the absolute paths `froms` (longest
/// first; ending at a path boundary, starting where [`starts_a_path`] says)
/// replaced by `to`, except those under one of `keeps`. One left-to-right pass
/// over `text`: what was written is never looked at again. `text` can be a
/// whole command line, so an occurrence may sit in the middle
/// (`-I/repo/include`, `-o /repo/x.o`).
fn rewrite_text(text: &str, froms: &[&str], to: &str, keeps: &[&str]) -> String {
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < text.len() {
        let here = &text[index..];
        if let Some(from) = froms
            .iter()
            .filter(|from| !from.is_empty())
            .find(|from| starts_with_path(here, from) && starts_a_path(&text[..index]))
        {
            // A path with `.` / `..` in it (`/repo/build/../src`): judged, and
            // written, in its normalized form. The word is looked for after `from`,
            // whose own text (a drive's `:`, a space) is not a word end.
            let skip = from.len();
            let word_end = here[skip..]
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ';' | ':' | ','))
                .map_or(here.len(), |i| skip + i);
            let word = &here[..word_end];
            let has_dots = word
                .split(|c| c == '/' || (cfg!(windows) && c == '\\'))
                .any(|part| part == "." || part == "..");
            let normalized = normalize_lexically(Path::new(word));
            let normalized = normalized.to_string_lossy();
            if has_dots {
                let kept = keeps.iter().any(|k| starts_with_path(&normalized, k));
                match path_prefix_len(&normalized, from) {
                    Some(n) if !kept && starts_with_path(&normalized, from) => {
                        out.push_str(&respell(to, word));
                        out.push_str(&respell(&normalized[n..], word));
                    }
                    _ => out.push_str(word),
                }
                index += word_end;
                continue;
            }
        }
        let replaced = froms
            .iter()
            .filter(|from| !from.is_empty())
            .find(|from| starts_with_path(here, from) && starts_a_path(&text[..index]))
            .filter(|from| {
                !keeps
                    .iter()
                    .any(|k| path_prefix_len(k, from).is_some() && starts_with_path(here, k))
            });
        if let Some(from) = replaced {
            out.push_str(&respell(to, &here[..from.len()]));
            index += from.len();
            continue;
        }
        let c = here.chars().next().expect("index is inside text");
        out.push(c);
        index += c.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `text` with the separators of this OS: the databases of these tests are built from
    /// native paths (`Path::join`), so a Windows path is not spelled with a mix of both.
    fn n(text: &str) -> String {
        text.replace('/', std::path::MAIN_SEPARATOR_STR)
    }

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn find_prefers_the_root_then_build_then_nested_directories_by_name() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert_eq!(find(root), None);

        write(&root.join("zz/out/deep/compile_commands.json"), "[]");
        assert_eq!(find(root), None, "three levels down is out of reach");

        write(&root.join("zz/compile_commands.json"), "[]");
        write(&root.join("aa/b/compile_commands.json"), "[]");
        assert_eq!(
            find(root),
            Some(root.join("zz/compile_commands.json")),
            "the shallower level wins over a deeper, earlier-named one"
        );

        write(&root.join("build/compile_commands.json"), "[]");
        assert_eq!(find(root), Some(root.join("build/compile_commands.json")));

        write(&root.join("compile_commands.json"), "[]");
        assert_eq!(find(root), Some(root.join("compile_commands.json")));
    }

    #[test]
    fn find_skips_hidden_and_node_modules_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        write(&root.join(".cache/compile_commands.json"), "[]");
        write(&root.join("node_modules/compile_commands.json"), "[]");
        write(&root.join(".git/x/compile_commands.json"), "[]");
        assert_eq!(find(root), None);
    }

    #[cfg(unix)]
    #[test]
    fn find_follows_a_symbolic_link_to_the_file_but_not_to_a_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("repo");
        let elsewhere = tmp.path().join("elsewhere");
        write(&elsewhere.join("compile_commands.json"), "[]");
        std::fs::create_dir_all(&root).unwrap();
        std::os::unix::fs::symlink(&elsewhere, root.join("linked")).unwrap();
        assert_eq!(find(&root), None, "a linked directory is not searched");

        std::os::unix::fs::symlink(
            elsewhere.join("compile_commands.json"),
            root.join("compile_commands.json"),
        )
        .unwrap();
        assert_eq!(find(&root), Some(root.join("compile_commands.json")));
    }

    #[test]
    fn prepare_copies_the_worktree_file_unchanged() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("wt");
        let dest = tmp.path().join("data/cpp/1");
        write(
            &root.join("build/compile_commands.json"),
            "[ {\"file\": \"/x/a.cpp\"} ]",
        );
        prepare(&root, None, &dest).unwrap();
        assert_eq!(
            std::fs::read_to_string(dest.join("compile_commands.json")).unwrap(),
            "[ {\"file\": \"/x/a.cpp\"} ]"
        );
        // Prepared again (a restart): replaced, no temporary file left.
        write(&root.join("build/compile_commands.json"), "[]");
        prepare(&root, None, &dest).unwrap();
        assert_eq!(
            std::fs::read_to_string(dest.join("compile_commands.json")).unwrap(),
            "[]"
        );
        assert!(!dest.join("compile_commands.json.tmp").exists());
    }

    #[test]
    fn prepare_without_any_file_fails_with_the_not_found_reason() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("wt");
        let origin = tmp.path().join("repo");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&origin).unwrap();
        let dest = tmp.path().join("data");
        assert_eq!(prepare(&root, None, &dest), Err(NOT_FOUND_REASON.into()));
        assert_eq!(
            prepare(&root, Some(&origin), &dest),
            Err(NOT_FOUND_REASON.into())
        );
        assert!(!dest.exists(), "nothing is created when nothing is found");
    }

    #[test]
    fn prepare_falls_back_to_the_original_repository_and_rewrites_its_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp_path = serpiff_lsp::canonical_path(tmp.path());
        let origin = tmp_path.join("repo");
        let root = tmp_path.join("wt");
        std::fs::create_dir_all(&root).unwrap();
        let o = origin.to_str().unwrap();
        let entries = serde_json::json!([{
            "directory": n(&format!("{o}/build")),
            "file": n(&format!("{o}/src/a.cpp")),
            "output": n(&format!("{o}/build/a.o")),
            "command": n(&format!("c++ -I{o}/include -I{o}/build/gen -o {o}/build/a.o -c {o}/src/a.cpp")),
        }, {
            "directory": n(&format!("{o}/build")),
            "file": n(&format!("{o}/src/b.cpp")),
            "arguments": ["c++", n(&format!("-I{o}/include")), n(&format!("-I{o}/build/gen")),
                          n(&format!("-I{o}2/other")), "-c", n(&format!("{o}/src/b.cpp"))],
        }]);
        write(
            &origin.join("build/compile_commands.json"),
            &entries.to_string(),
        );
        let dest = tmp_path.join("data/cpp/1");
        prepare(&root, Some(&origin), &dest).unwrap();

        let copied: Value = serde_json::from_str(
            &std::fs::read_to_string(dest.join("compile_commands.json")).unwrap(),
        )
        .unwrap();
        let w = root.to_str().unwrap();
        // `directory` is the build directory itself: kept.
        assert_eq!(copied[0]["directory"], n(&format!("{o}/build")));
        assert_eq!(copied[0]["file"], n(&format!("{w}/src/a.cpp")));
        assert_eq!(copied[0]["output"], n(&format!("{o}/build/a.o")));
        assert_eq!(
            copied[0]["command"],
            n(&format!(
                "c++ -I{w}/include -I{o}/build/gen -o {o}/build/a.o -c {w}/src/a.cpp"
            ))
        );
        assert_eq!(
            copied[1]["arguments"],
            serde_json::json!([
                "c++",
                n(&format!("-I{w}/include")),
                n(&format!("-I{o}/build/gen")),
                n(&format!("-I{o}2/other")),
                "-c",
                n(&format!("{w}/src/b.cpp"))
            ])
        );
    }

    // CMake writes the paths of a Windows build with `/`; the repository, in `\`, is still found.
    #[cfg(windows)]
    #[test]
    fn prepare_rewrites_a_database_that_spells_its_paths_with_slashes() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp_path = serpiff_lsp::canonical_path(tmp.path());
        let origin = tmp_path.join("repo");
        let root = tmp_path.join("wt");
        let data = tmp_path.join("data");
        write(&root.join("src").join("a.cpp"), "");
        let slashes = |path: &Path| path.to_str().unwrap().replace('\\', "/");
        let (o, w) = (slashes(&origin), slashes(&root));
        let entries = serde_json::json!([{
            "directory": format!("{o}/build"),
            "file": "../src/a.cpp",
            "command": format!("c++ -I../include -I{o}/include -I{o}/build/gen -c ../src/a.cpp -o a.o"),
        }, {
            "directory": format!("{o}/build"),
            "file": format!("{o}/src/b.cpp"),
            "arguments": ["c++", format!("-I{o}/include"), "-c", format!("{o}/src/b.cpp")],
        }]);
        write(
            &origin.join("build").join("compile_commands.json"),
            &entries.to_string(),
        );
        prepare(&root, Some(&origin), &data).unwrap();
        let copied: Value = serde_json::from_str(
            &std::fs::read_to_string(data.join("compile_commands.json")).unwrap(),
        )
        .unwrap();
        let native = |rel: &[&str]| {
            rel.iter()
                .fold(root.clone(), |path, part| path.join(part))
                .to_str()
                .unwrap()
                .to_string()
        };
        // `file` is made absolute and moved to the worktree; the build directory is kept in
        // the spelling it was written in.
        assert_eq!(copied[0]["file"], native(&["src", "a.cpp"]));
        assert_eq!(copied[0]["directory"], format!("{o}/build"));
        assert_eq!(
            copied[0]["command"],
            format!(
                "c++ -I{} -I{w}/include -I{o}/build/gen -c {} -o a.o",
                native(&["include"]),
                native(&["src", "a.cpp"])
            )
        );
        assert_eq!(copied[1]["file"], native(&["src", "b.cpp"]));
        assert_eq!(
            copied[1]["arguments"],
            serde_json::json!([
                "c++",
                format!("-I{w}/include"),
                "-c",
                format!("{w}/src/b.cpp")
            ])
        );
    }

    #[test]
    fn prepare_names_the_first_existing_source_file_to_open() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp_path = serpiff_lsp::canonical_path(tmp.path());
        let root = tmp_path.join("wt");
        let elsewhere = tmp_path.join("gen");
        write(&root.join("src/b.cpp"), "");
        write(&root.join("src/c.cpp"), "");
        write(&elsewhere.join("g.cpp"), "");
        let r = root.to_str().unwrap();
        let entries = serde_json::json!([
            {"directory": r, "file": format!("{r}/src/missing.cpp")},
            {"directory": r, "file": "relative-missing.cpp"},
            {"directory": elsewhere.to_str().unwrap(), "file": "g.cpp"},
            {"directory": format!("{r}/src"), "file": "b.cpp"},
            {"directory": r, "file": format!("{r}/src/c.cpp")},
        ]);
        write(&root.join("compile_commands.json"), &entries.to_string());
        let opened = prepare(&root, None, &tmp_path.join("data")).unwrap();
        // A file inside the worktree beats an earlier one outside it.
        assert_eq!(opened, Some(root.join("src/b.cpp")));

        let outside_only = serde_json::json!([
            {"directory": elsewhere.to_str().unwrap(), "file": "g.cpp"},
        ]);
        write(
            &root.join("compile_commands.json"),
            &outside_only.to_string(),
        );
        let opened = prepare(&root, None, &tmp_path.join("data")).unwrap();
        assert_eq!(opened, Some(elsewhere.join("g.cpp")));

        write(&root.join("compile_commands.json"), "[]");
        assert_eq!(prepare(&root, None, &tmp_path.join("data")), Ok(None));
        write(&root.join("compile_commands.json"), "not json");
        assert_eq!(
            prepare(&root, None, &tmp_path.join("data")),
            Ok(None),
            "a file clangd can't read is its own business"
        );
    }

    /// Entries of an original repository `o` whose database sits at
    /// `db_dir`; the checks below are about which paths get rewritten.
    fn origin_fixture(tmp_path: &Path, db_in_build_via_link: bool) -> (PathBuf, PathBuf, PathBuf) {
        let origin = tmp_path.join("repo");
        let root = tmp_path.join("wt");
        std::fs::create_dir_all(&root).unwrap();
        let o = origin.to_str().unwrap();
        let entries = serde_json::json!([{
            "directory": format!("{o}/build"),
            "file": format!("{o}/src/a.cpp"),
            "command": format!("c++ -I{o}/include -I{o}/build/gen -c {o}/src/a.cpp"),
        }]);
        write(&origin.join("src/a.cpp"), "");
        if db_in_build_via_link {
            write(
                &origin.join("build/compile_commands.json"),
                &entries.to_string(),
            );
            #[cfg(unix)]
            std::os::unix::fs::symlink(
                origin.join("build/compile_commands.json"),
                origin.join("compile_commands.json"),
            )
            .unwrap();
        } else {
            // Bear: a real file at the top of the repository.
            write(&origin.join("compile_commands.json"), &entries.to_string());
        }
        (origin, root, tmp_path.join("data"))
    }

    #[cfg(unix)]
    #[test]
    fn a_symbolic_link_at_the_repository_top_keeps_the_real_build_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp_path = serpiff_lsp::canonical_path(tmp.path());
        let (origin, root, data) = origin_fixture(&tmp_path, true);
        write(&root.join("src/a.cpp"), "");
        let opened = prepare(&root, Some(&origin), &data).unwrap();
        let copied = std::fs::read_to_string(data.join("compile_commands.json")).unwrap();
        let (o, w) = (origin.to_str().unwrap(), root.to_str().unwrap());
        // The link made the file look like it was at the top; the build
        // directory is where the link points.
        assert!(copied.contains(&format!("-I{w}/include")), "{copied}");
        assert!(copied.contains(&format!("-I{o}/build/gen")), "{copied}");
        assert!(copied.contains(&format!("\"{w}/src/a.cpp\"")), "{copied}");
        assert_eq!(opened, Some(root.join("src/a.cpp")));
    }

    #[test]
    fn a_database_written_at_the_repository_top_has_no_build_directory_to_keep() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp_path = serpiff_lsp::canonical_path(tmp.path());
        let (origin, root, data) = origin_fixture(&tmp_path, false);
        write(&root.join("src/a.cpp"), "");
        let opened = prepare(&root, Some(&origin), &data).unwrap();
        let copied: Value = serde_json::from_str(
            &std::fs::read_to_string(data.join("compile_commands.json")).unwrap(),
        )
        .unwrap();
        let w = root.to_str().unwrap();
        // Nothing is kept: the build directory's own paths move too.
        assert_eq!(copied[0]["directory"], format!("{w}/build"));
        assert_eq!(
            copied[0]["command"],
            format!("c++ -I{w}/include -I{w}/build/gen -c {w}/src/a.cpp")
        );
        // The file to open is the worktree's, not the original repository's.
        assert_eq!(opened, Some(root.join("src/a.cpp")));
    }

    #[test]
    fn a_relative_file_is_made_absolute_against_its_directory_before_rewriting() {
        // Meson: `directory` is the build directory, `file` is `../src/a.cpp`.
        let tmp = tempfile::tempdir().unwrap();
        let tmp_path = serpiff_lsp::canonical_path(tmp.path());
        let origin = tmp_path.join("repo");
        let root = tmp_path.join("wt");
        let data = tmp_path.join("data");
        write(&root.join("src/a.cpp"), "");
        let o = origin.to_str().unwrap();
        let entries = serde_json::json!([{
            "directory": n(&format!("{o}/build")),
            "file": "../src/a.cpp",
            "arguments": ["c++", "-I../include", "-I.", "-Isrc", "-isystem", "../third_party",
                          "-I", "gen", "-c", "../src/a.cpp"],
            "command": "c++ -I../include -Isrc -iquote ../inc -c ../src/a.cpp -o a.o",
        }]);
        write(
            &origin.join("build/compile_commands.json"),
            &entries.to_string(),
        );
        let opened = prepare(&root, Some(&origin), &data).unwrap();
        let copied: Value = serde_json::from_str(
            &std::fs::read_to_string(data.join("compile_commands.json")).unwrap(),
        )
        .unwrap();
        let w = root.to_str().unwrap();
        assert_eq!(copied[0]["file"], n(&format!("{w}/src/a.cpp")));
        // The build directory is kept. Relative include directories inside
        // the repository but outside it move to the worktree; the build
        // directory's own (`-I.`, `-Isrc`, `-I gen`) stay; the input file
        // agrees with `file`.
        assert_eq!(copied[0]["directory"], n(&format!("{o}/build")));
        let abs = |rel: &str| root.join(rel).to_string_lossy().into_owned();
        assert_eq!(
            copied[0]["arguments"],
            serde_json::json!([
                "c++",
                n(&format!("-I{}", abs("include"))),
                "-I.",
                "-Isrc",
                "-isystem",
                abs("third_party"),
                "-I",
                "gen",
                "-c",
                n(&format!("{w}/src/a.cpp")),
            ])
        );
        assert_eq!(
            copied[0]["command"],
            n(&format!(
                "c++ -I{} -Isrc -iquote {} -c {w}/src/a.cpp -o a.o",
                abs("include"),
                abs("inc")
            ))
        );
        assert_eq!(opened, Some(root.join("src/a.cpp")));
    }

    #[cfg(unix)]
    #[test]
    fn the_repository_is_also_replaced_in_the_form_it_was_given() {
        let tmp = tempfile::tempdir().unwrap();
        let tmp_path = serpiff_lsp::canonical_path(tmp.path());
        let real = tmp_path.join("real");
        let link = tmp_path.join("link");
        let root = tmp_path.join("wt");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let l = link.to_str().unwrap();
        let entries = serde_json::json!([{
            "directory": l,
            "file": format!("{l}/a.cpp"),
            "command": format!("c++ -I{l}/include -c {l}/a.cpp"),
        }]);
        write(&real.join("compile_commands.json"), &entries.to_string());
        let data = tmp_path.join("data");
        // The original repository is given through the link; the database
        // spells it the same way, which is not the canonical form.
        prepare(&root, Some(&link), &data).unwrap();
        let copied = std::fs::read_to_string(data.join("compile_commands.json")).unwrap();
        assert!(!copied.contains(l), "{copied}");
        assert!(
            copied.contains(&format!("{}/a.cpp", root.display())),
            "{copied}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_worktree_inside_the_repository_given_by_a_non_canonical_path_is_rewritten_once() {
        let tmp = tempfile::tempdir().unwrap();
        let canonical = serpiff_lsp::canonical_path(tmp.path());
        // The repository, reached through a link (as `/tmp` -> `/private/tmp`
        // does), with the worktree inside it.
        let real = canonical.join("real");
        let link = canonical.join("link");
        std::fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let repo = real.join("repo");
        let root = repo.join(".worktrees/x");
        write(&root.join("src/a.cpp"), "");
        let c = repo.to_str().unwrap();
        let entries = serde_json::json!([{
            "directory": format!("{c}/build"),
            "file": format!("{c}/src/a.cpp"),
            "command": format!("c++ -I{c}/include -c {c}/src/a.cpp"),
        }]);
        write(
            &repo.join("build/compile_commands.json"),
            &entries.to_string(),
        );
        let data = canonical.join("data");
        let origin = link.join("repo");
        let opened = prepare(&root, Some(&origin), &data).unwrap();
        let copied: Value = serde_json::from_str(
            &std::fs::read_to_string(data.join("compile_commands.json")).unwrap(),
        )
        .unwrap();
        let w = root.to_str().unwrap();
        assert_eq!(copied[0]["file"], format!("{w}/src/a.cpp"));
        assert_eq!(
            copied[0]["command"],
            format!("c++ -I{w}/include -c {w}/src/a.cpp")
        );
        assert_eq!(opened, Some(root.join("src/a.cpp")));
    }

    #[test]
    fn rewrite_text_does_not_look_at_what_it_wrote_and_tries_the_longest_form_first() {
        // `/wt` is inside `/repo`; the short form is the prefix of the long one.
        let r = |text: &str| rewrite_text(text, &["/private/repo", "/repo"], "/repo/.wt/x", &[]);
        assert_eq!(r("/private/repo/src"), "/repo/.wt/x/src");
        assert_eq!(r("/repo/src"), "/repo/.wt/x/src");
        assert_eq!(
            r("-I/repo/a -I/private/repo/b"),
            "-I/repo/.wt/x/a -I/repo/.wt/x/b"
        );
    }

    #[test]
    fn rewrite_text_replaces_after_an_option_of_any_length_or_a_quoted_word() {
        let r = |text: &str| rewrite_text(text, &["/repo"], "/wt", &[]);
        assert_eq!(r("\"-I/repo/a b\""), "\"-I/wt/a b\"");
        assert_eq!(r("'-I/repo/a'"), "'-I/wt/a'");
        assert_eq!(r("c++ -idirafter/repo/a"), "c++ -idirafter/wt/a");
        assert_eq!(r("-iframework/repo/a"), "-iframework/wt/a");
        assert_eq!(r("x-iframework/repo/a"), "x-iframework/repo/a");
    }

    // A database of a Windows build spells paths with `/` (CMake), with `\`, or in a mix,
    // and a drive letter in either case; the repository is found in all of them.
    #[cfg(windows)]
    #[test]
    fn rewrite_text_matches_windows_spellings() {
        let r = |text: &str| rewrite_text(text, &[r"C:\x\repo"], r"C:\x\wt", &[r"C:\x\repo\build"]);
        // Forward slashes: the answer is written with them too.
        assert_eq!(r("-IC:/x/repo/include"), "-IC:/x/wt/include");
        assert_eq!(r("C:/x/repo/src/a.cpp"), "C:/x/wt/src/a.cpp");
        // Backslashes, and a mix.
        assert_eq!(r(r"C:\x\repo\src\a.cpp"), r"C:\x\wt\src\a.cpp");
        assert_eq!(r(r"C:\x\repo/src/a.cpp"), r"C:\x\wt/src/a.cpp");
        // The case of the drive letter and of the names.
        assert_eq!(r("c:/X/Repo/src/a.cpp"), "C:/x/wt/src/a.cpp");
        // The build directory is kept in every spelling, a longer name is not it.
        assert_eq!(r("C:/x/repo/build/a.o"), "C:/x/repo/build/a.o");
        assert_eq!(r(r"c:\x\repo/build\a.o"), r"c:\x\repo/build\a.o");
        assert_eq!(r("C:/x/repo/build2/a.o"), "C:/x/wt/build2/a.o");
        // `..` (either separator) is judged in the normalized form, and a drive's `:` does
        // not end the word.
        assert_eq!(r("-IC:/x/repo/build/../src -c"), "-IC:/x/wt/src -c");
        assert_eq!(r(r"-IC:\x\repo\build\..\src -c"), r"-IC:\x\wt\src -c");
        assert_eq!(
            r("-IC:/x/repo/src/../build/gen"),
            "-IC:/x/repo/src/../build/gen"
        );
        // Another repository with the same start is not this one.
        assert_eq!(r("C:/x/repo2/a.cpp"), "C:/x/repo2/a.cpp");
    }

    #[test]
    fn rewrite_text_judges_a_path_with_dots_in_its_normalized_form() {
        let r = |text: &str| rewrite_text(text, &["/repo"], "/wt", &["/repo/build"]);
        // Out of the build directory: replaced, and written normalized.
        assert_eq!(r("-I/repo/build/../src -c"), "-I/wt/src -c");
        assert_eq!(r("/repo/./src/a.cpp"), "/wt/src/a.cpp");
        // Into the build directory: kept as written.
        assert_eq!(r("-I/repo/src/../build/gen"), "-I/repo/src/../build/gen");
        // A list of paths: each one on its own, and a trailing `/` stays.
        assert_eq!(r("-DP=/repo/a;/repo/b/"), "-DP=/wt/a;/wt/b/");
        assert_eq!(
            r("-I/repo/src/../build/gen;/repo/c"),
            "-I/repo/src/../build/gen;/wt/c"
        );
        assert_eq!(r("-I/repo/include/"), "-I/wt/include/");
        // Out of the repository altogether: untouched.
        assert_eq!(r("-I/repo/../other"), "-I/repo/../other");
    }

    #[test]
    fn rewrite_text_needs_a_path_to_start_at_the_match() {
        let r = |text: &str| rewrite_text(text, &["/repo"], "/wt", &[]);
        assert_eq!(r("/other/repo/src"), "/other/repo/src");
        assert_eq!(r("x/repo/src"), "x/repo/src");
        assert_eq!(r("-I/repo/a"), "-I/wt/a");
        assert_eq!(
            r("c++ -isystem/repo/a -o/repo/o"),
            "c++ -isystem/wt/a -o/wt/o"
        );
        assert_eq!(
            r("--sysroot=/repo -DX=/repo,/repo"),
            "--sysroot=/wt -DX=/wt,/wt"
        );
        assert_eq!(r("'/repo/a' \"/repo/b\""), "'/wt/a' \"/wt/b\"");
        assert_eq!(r("a-I/repo"), "a-I/repo");
    }

    #[test]
    fn rewrite_text_respects_path_boundaries() {
        let r = |text: &str| rewrite_text(text, &["/repo"], "/wt", &[]);
        assert_eq!(r("/repo"), "/wt");
        assert_eq!(r("/repo/src"), "/wt/src");
        assert_eq!(r("/repo2/src"), "/repo2/src");
        assert_eq!(r("/repo-old/src"), "/repo-old/src");
        assert_eq!(r("-I/repo/a -I/repo/b"), "-I/wt/a -I/wt/b");
        assert_eq!(r("--sysroot=/repo"), "--sysroot=/wt");
        assert_eq!(r("\"/repo/a b\""), "\"/wt/a b\"");
        assert_eq!(r("no paths"), "no paths");
        assert_eq!(rewrite_text("/repo/x", &[""], "/wt", &[]), "/repo/x");
    }

    #[test]
    fn rewrite_text_keeps_the_build_directory() {
        let r = |text: &str| rewrite_text(text, &["/repo"], "/wt", &["/repo/build"]);
        assert_eq!(r("/repo/build"), "/repo/build");
        assert_eq!(r("/repo/build/gen/x.h"), "/repo/build/gen/x.h");
        assert_eq!(r("/repo/builder/x.h"), "/wt/builder/x.h");
        assert_eq!(
            r("-I/repo/src -I/repo/build/gen"),
            "-I/wt/src -I/repo/build/gen"
        );
        // A build directory outside the repository changes nothing.
        assert_eq!(
            rewrite_text("/repo/src", &["/repo"], "/wt", &["/elsewhere/build"]),
            "/wt/src"
        );
    }

    #[test]
    fn prepare_reports_an_unreadable_origin_file() {
        let tmp = tempfile::tempdir().unwrap();
        let origin = tmp.path().join("repo");
        let root = tmp.path().join("wt");
        std::fs::create_dir_all(&root).unwrap();
        write(&origin.join("compile_commands.json"), "not json");
        let err = prepare(&root, Some(&origin), &tmp.path().join("data")).unwrap_err();
        assert!(err.starts_with("could not read"), "{err}");
    }
}
