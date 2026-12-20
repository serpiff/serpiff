//! Generated-file detection (Issue #305 / #320 / #321, docs/design.md §23 "生成ファイル").
//!
//! The `.gitattributes` `linguist-generated` attribute decides first
//! ([`is_generated`]); only when it is unspecified are the path and the
//! content looked at ([`is_generated_content`]).
//!
//! The path and content checks are a port of every rule of Linguist's
//! `Linguist::Generated#generated?` (`lib/linguist/generated.rb`, github-linguist/linguist
//! commit `767853446a7763ee1d1f04c8bdc4d2f92d834037`). Each rule keeps its
//! Ruby name (`cargo_lock?`, `generated_go?`, ...) in [`PATH_RULES`] /
//! [`CONTENT_RULES`] so a change in Linguist can be followed by hand. Details
//! kept as Linguist has them:
//!
//! - `name` is the whole path from the repository root, and most patterns are
//!   not anchored (`Cargo\.lock` also matches `x/Cargo.lock.bak`).
//! - The extension is Ruby's `File.extname` ([`extname`]).
//! - Only the first [`MAX_SIZE`] bytes of the content are looked at (the size
//!   GitHub judges by, measured; not Linguist's `LazyBlob::MAX_SIZE`, 128 KiB); `lines` is `data.split("\n", -1)`, and a line's
//!   length is its byte length.
//! - Linguist reads blobs as binary (ASCII-8BIT) strings, so every pattern
//!   here is an ASCII-only `regex::bytes` pattern (`(?-u)`) and invalid UTF-8
//!   never makes a rule fail or raise. Ruby's `^` / `$` are always line
//!   anchors, hence `(?m)`.
//!
//! On top of those, serpiff also treats lock files Linguist leaves alone as
//! generated ([`SERPIFF_LOCK_FILES`], matched against the last path element
//! only).
//!
//! Path rules are checked first and read no content; a content rule is only
//! run for a file whose extension (or name) it is about ([`may_be_generated_by_content`]),
//! so a caller can avoid reading blobs that cannot matter.

use std::cell::OnceCell;
use std::sync::LazyLock;

use regex::bytes::{Regex, RegexSet};

/// Only this many leading bytes (500 KiB = 512,000) are judged. Measured on
/// GitHub's pull request diffs (2026-10-12): a `//# sourceMappingURL` ending
/// exactly at byte 512,000 counts, one byte further does not, so the content is
/// truncated, not skipped. Linguist's `LazyBlob::MAX_SIZE` is 128 KiB; GitHub
/// reads more than that.
pub const MAX_SIZE: usize = 500 * 1024;

/// Lock files serpiff treats as generated although Linguist does not (the
/// last path element must equal one of these exactly).
pub const SERPIFF_LOCK_FILES: &[&str] = &[
    "go.sum",
    "yarn.lock",
    "Gemfile.lock",
    "Podfile.lock",
    "pubspec.lock",
    "mix.lock",
    "packages.lock.json",
    "gradle.lockfile",
];

/// Ruby's `File.extname(path)`: from the last `.` of the last path element,
/// ignoring leading dots (`.babelrc` has none); a trailing `.` gives `"."`.
pub fn extname(path: &str) -> &str {
    let base = path.rsplit('/').next().unwrap_or(path);
    let trimmed = base.trim_start_matches('.');
    match trimmed.rfind('.') {
        Some(i) => &trimmed[i..],
        None => "",
    }
}

// ---------------------------------------------------------------------------
// Path rules
// ---------------------------------------------------------------------------

/// Linguist's rules that look at the name only, as `(Ruby name, pattern)`.
/// Compiled once into one [`RegexSet`] with `(?m-u)` in front (Ruby's `^` / `$`
/// are line anchors, and the blob is not UTF-8 aware). Rules that need the
/// extension (`xcode_file?`, the name half of `source_map?`) are in
/// [`path_rule`].
const PATH_RULES: &[(&str, &str)] = &[
    ("intellij_file?", r"(?:^|/)\.idea/"),
    ("cocoapods?", r"(^Pods|/Pods)/"),
    ("carthage_build?", r"(^|/)Carthage/Build/"),
    ("generated_graphql_relay?", r"__generated__/"),
    ("generated_net_designer_file?", r"(?i)\.designer\.(cs|vb)$"),
    (
        "generated_net_specflow_feature_file?",
        r"(?i)\.feature\.cs$",
    ),
    ("composer_lock?", r"composer\.lock"),
    ("cargo_lock?", r"Cargo\.lock"),
    ("cargo_orig?", r"Cargo\.toml\.orig"),
    ("deno_lock?", r"deno\.lock"),
    ("flake_lock?", r"(^|/)flake\.lock$"),
    ("bazel_lock?", r"(^|/)MODULE\.bazel\.lock$"),
    ("node_modules?", r"node_modules/"),
    // Ruby: `vendor\/((?!-)[-0-9A-Za-z]+(?<!-)\.)+(com|edu|gov|in|me|net|org|fm|io)`.
    // Lookarounds rewritten: a label neither starts nor ends with `-`.
    (
        "go_vendor?",
        r"vendor/([0-9A-Za-z]([-0-9A-Za-z]*[0-9A-Za-z])?\.)+(com|edu|gov|in|me|net|org|fm|io)",
    ),
    ("go_lock?", r"(Gopkg|glide)\.lock"),
    ("package_resolved?", r"Package\.resolved"),
    ("poetry_lock?", r"poetry\.lock"),
    ("pdm_lock?", r"pdm\.lock"),
    ("uv_lock?", r"uv\.lock"),
    ("pixi_lock?", r"pixi\.lock"),
    // The `.` in `esy.lock` is unescaped in Linguist.
    ("esy_lock?", r"(^|/)(\w+\.)?esy.lock$"),
    (
        "npm_shrinkwrap_or_package_lock?",
        r"npm-shrinkwrap\.json|package-lock\.json",
    ),
    ("pnpm_lock?", r"pnpm-lock\.yaml"),
    ("bun_lock?", r"(?:^|/)bun\.lockb?$"),
    ("terraform_lock?", r"(?:^|/)\.terraform\.lock\.hcl$"),
    ("generated_yarn_plugnplay?", r"(^|/)\.pnp\..*$"),
    ("godeps?", r"Godeps/"),
    ("generated_by_zephir?", r".\.zep\.(?:c|h|php)$"),
    ("htmlcov?", r"(?:^|/)htmlcov/"),
    ("pipenv_lock?", r"Pipfile\.lock"),
    ("gradle_wrapper?", r"(?i)(?:^|/)gradlew(?:\.bat)?$"),
    ("maven_wrapper?", r"(?i)(?:^|/)mvnw(?:\.cmd)?$"),
    ("mise_lock?", r"(?:^|/)mise(?:\.[^/]+)?\.lock$"),
    ("secrets_baseline?", r"(?:^|/)\.secrets\.baseline$"),
    (
        "julia_manifest?",
        r"(?:^|/)(Julia)?Manifest(-v\d+\.\d+)?\.toml$",
    ),
    ("generated_pascal_tlb?", r"(?i)_tlb\.pas$"),
    (
        "generated_sqlx_query?",
        r"(?:^|/)\.sqlx/query-[a-f\d]{64}\.json$",
    ),
];

static PATH_SET: LazyLock<RegexSet> = LazyLock::new(|| {
    RegexSet::new(PATH_RULES.iter().map(|(_, p)| format!("(?m-u){p}")))
        .expect("path rule patterns compile")
});

/// Name half of `source_map?` (`name =~ /(\.css|\.js)\.map$/i`, only for an
/// extension of `.map`).
static SOURCE_MAP_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m-u)(?i)(\.css|\.js)\.map$").expect("regex"));

/// `xcode_file?`
const XCODE_EXTENSIONS: &[&str] = &[".nib", ".xcworkspacedata", ".xcuserstate"];

fn is_serpiff_lock_file(path: &str) -> bool {
    let last = path.rsplit('/').next().unwrap_or(path);
    SERPIFF_LOCK_FILES.contains(&last)
}

/// The name of the first path rule that makes `path` generated: a Linguist
/// rule's Ruby name, or `"serpiff:lock_file"`. Reads no content.
pub fn path_rule(path: &str) -> Option<&'static str> {
    let ext = extname(path);
    if XCODE_EXTENSIONS.contains(&ext) {
        return Some("xcode_file?");
    }
    if let Some(i) = PATH_SET.matches(path.as_bytes()).iter().next() {
        return Some(PATH_RULES[i].0);
    }
    if ext.eq_ignore_ascii_case(".map") && SOURCE_MAP_NAME.is_match(path.as_bytes()) {
        return Some("source_map?");
    }
    is_serpiff_lock_file(path).then_some("serpiff:lock_file")
}

/// Whether the path alone makes a file generated (docs/design.md §23): the
/// Linguist rules that do not read content plus serpiff's lock files.
pub fn is_generated_path(path: &str) -> bool {
    let ext = extname(path);
    XCODE_EXTENSIONS.contains(&ext)
        || PATH_SET.is_match(path.as_bytes())
        || (ext.eq_ignore_ascii_case(".map") && SOURCE_MAP_NAME.is_match(path.as_bytes()))
        || is_serpiff_lock_file(path)
}

// ---------------------------------------------------------------------------
// Content rules
// ---------------------------------------------------------------------------

/// What a rule's guard can see: the path and its `File.extname`.
struct Name<'a> {
    path: &'a str,
    ext: &'a str,
}

impl<'a> Name<'a> {
    fn new(path: &'a str) -> Self {
        Name {
            path,
            ext: extname(path),
        }
    }

    /// `extname` is one of `list` (case-sensitive).
    fn ext_in(&self, list: &[&str]) -> bool {
        list.contains(&self.ext)
    }

    /// `extname.downcase == ext` (`ext` lower case).
    fn ext_ci(&self, ext: &str) -> bool {
        self.ext.eq_ignore_ascii_case(ext)
    }
}

/// Linguist's `lines` (`data.split("\n", -1)`, `[]` for empty data), built on
/// first use and shared by the rules of one call.
struct Lines<'a> {
    data: &'a [u8],
    cell: OnceCell<Vec<&'a [u8]>>,
}

impl<'a> Lines<'a> {
    fn new(data: &'a [u8]) -> Self {
        Lines {
            data,
            cell: OnceCell::new(),
        }
    }

    fn all(&self) -> &[&'a [u8]] {
        self.cell.get_or_init(|| {
            if self.data.is_empty() {
                Vec::new()
            } else {
                self.data.split(|&b| b == b'\n').collect()
            }
        })
    }

    fn count(&self) -> usize {
        self.all().len()
    }

    /// `lines[i]`
    fn get(&self, i: usize) -> Option<&'a [u8]> {
        self.all().get(i).copied()
    }

    /// `lines[-k]`
    fn nth_from_end(&self, k: usize) -> Option<&'a [u8]> {
        let all = self.all();
        all.len().checked_sub(k).map(|i| all[i])
    }

    /// `lines.first(n)` (also `lines[0..n-1]`)
    fn first(&self, n: usize) -> &[&'a [u8]] {
        let all = self.all();
        &all[..n.min(all.len())]
    }

    /// `lines.last(n)`
    fn last(&self, n: usize) -> &[&'a [u8]] {
        let all = self.all();
        &all[all.len().saturating_sub(n)..]
    }

    /// `lines[i].include?(needle)` (false when there is no such line).
    fn has(&self, i: usize, needle: &str) -> bool {
        self.get(i).is_some_and(|l| contains(l, needle))
    }

    /// `lines[i].start_with?(prefix)`
    fn starts(&self, i: usize, prefix: &str) -> bool {
        self.get(i)
            .is_some_and(|l| l.starts_with(prefix.as_bytes()))
    }

    /// `lines.first(n).any? { |l| l.include?(needle) }`
    fn first_have(&self, n: usize, needle: &str) -> bool {
        self.first(n).iter().any(|l| contains(l, needle))
    }
}

/// `haystack.include?(needle)` on bytes.
fn contains(haystack: &[u8], needle: &str) -> bool {
    let n = needle.as_bytes();
    let Some((&first, _)) = n.split_first() else {
        return true;
    };
    let mut from = 0;
    while let Some(off) = haystack[from..].iter().position(|&b| b == first) {
        let at = from + off;
        if haystack[at..].starts_with(n) {
            return true;
        }
        from = at + 1;
    }
    false
}

/// A regex compiled once, on first use. The pattern gets `(?m-u)` in front.
macro_rules! re {
    ($p:expr) => {{
        static RE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(concat!("(?m-u)", $p)).expect("regex"));
        &*RE
    }};
}

struct ContentRule {
    /// Linguist's method name.
    name: &'static str,
    /// The extension / name condition under which the rule can say yes (the
    /// `return false unless extname == ...` lines of the Ruby rule).
    applies: fn(&Name) -> bool,
    /// The rest of the rule, once `applies`.
    check: fn(&Lines) -> bool,
}

macro_rules! rule {
    ($name:literal, $applies:expr, $check:expr) => {
        ContentRule {
            name: $name,
            applies: $applies,
            check: $check,
        }
    };
}

const PROTOBUF_EXTENSIONS: &[&str] = &[".py", ".java", ".h", ".cc", ".cpp", ".m", ".rb", ".php"];
const APACHE_THRIFT_EXTENSIONS: &[&str] = &[
    ".rb", ".py", ".go", ".js", ".m", ".java", ".h", ".cc", ".cpp", ".php",
];
const HAXE_EXTENSIONS: &[&str] = &[".js", ".py", ".lua", ".cpp", ".h", ".java", ".cs", ".php"];

/// Linguist's content rules in the order of `generated?`. (`generated?` is an
/// `||` chain, so the order only matters for cost.)
static CONTENT_RULES: &[ContentRule] = &[
    rule!(
        "minified_files?",
        |n| n.ext_ci(".js") || n.ext_ci(".css"),
        minified_files
    ),
    rule!(
        "has_source_map?",
        |n| n.ext_ci(".js") || n.ext_ci(".css"),
        has_source_map
    ),
    rule!("source_map?", |n| n.ext_ci(".map"), source_map_content),
    rule!(
        "compiled_coffeescript?",
        |n| n.ext == ".js",
        compiled_coffeescript
    ),
    rule!("generated_parser?", |n| n.ext == ".js", generated_parser),
    rule!(
        "generated_net_docfile?",
        |n| n.ext_ci(".xml"),
        generated_net_docfile
    ),
    rule!(
        "generated_postscript?",
        |n| n.ext_in(&[".ps", ".eps", ".pfa"]),
        generated_postscript
    ),
    rule!("generated_go?", |n| n.ext == ".go", generated_go),
    rule!(
        "generated_protocol_buffer_from_go?",
        |n| n.ext == ".proto",
        generated_protocol_buffer_from_go
    ),
    rule!(
        "generated_protocol_buffer?",
        |n| n.ext_in(PROTOBUF_EXTENSIONS),
        generated_protocol_buffer
    ),
    rule!(
        "generated_javascript_protocol_buffer?",
        |n| n.ext == ".js",
        generated_javascript_protocol_buffer
    ),
    rule!(
        "generated_typescript_protocol_buffer?",
        |n| n.ext == ".ts",
        generated_typescript_protocol_buffer
    ),
    rule!(
        "generated_twirp_ruby?",
        |n| n.ext == ".rb",
        generated_twirp_ruby
    ),
    rule!(
        "generated_apache_thrift?",
        |n| n.ext_in(APACHE_THRIFT_EXTENSIONS),
        generated_apache_thrift
    ),
    rule!(
        "generated_jni_header?",
        |n| n.ext == ".h",
        generated_jni_header
    ),
    rule!("vcr_cassette?", |n| n.ext == ".yml", vcr_cassette),
    rule!("generated_antlr?", |n| n.ext == ".g", generated_antlr),
    rule!(
        "compiled_cython_file?",
        |n| n.ext_in(&[".c", ".cpp"]),
        compiled_cython_file
    ),
    rule!("generated_module?", |n| n.ext == ".mod", generated_module),
    rule!(
        "generated_unity3d_meta?",
        |n| n.ext == ".meta",
        generated_unity3d_meta
    ),
    rule!("generated_racc?", |n| n.ext == ".rb", generated_racc),
    rule!("generated_jflex?", |n| n.ext == ".java", generated_jflex),
    rule!(
        "generated_grammarkit?",
        |n| n.ext == ".java",
        generated_grammarkit
    ),
    rule!(
        "generated_roxygen2?",
        |n| n.ext == ".Rd",
        generated_roxygen2
    ),
    rule!("generated_jison?", |n| n.ext == ".js", generated_jison),
    rule!(
        "generated_grpc_cpp?",
        |n| n.ext_in(&[".cpp", ".hpp", ".h", ".cc"]),
        generated_grpc_cpp
    ),
    rule!("generated_dart?", |n| n.ext == ".dart", generated_dart),
    rule!(
        "generated_perl_ppport_header?",
        |n| re!(r"ppport\.h$").is_match(n.path.as_bytes()),
        generated_perl_ppport_header
    ),
    rule!(
        "generated_gamemakerstudio?",
        |n| n.ext_in(&[".yy", ".yyp"]),
        generated_gamemakerstudio
    ),
    rule!(
        "generated_gimp?",
        |n| n.ext_in(&[".c", ".h"]),
        generated_gimp
    ),
    rule!(
        "generated_visualstudio6?",
        |n| n.ext_ci(".dsp"),
        generated_visualstudio6
    ),
    rule!(
        "generated_haxe?",
        |n| n.ext_in(HAXE_EXTENSIONS),
        generated_haxe
    ),
    rule!(
        "generated_html?",
        |n| n.ext_ci(".html") || n.ext_ci(".htm") || n.ext_ci(".xhtml"),
        generated_html
    ),
    rule!("generated_jooq?", |n| n.ext_ci(".java"), generated_jooq),
    rule!(
        "generated_sorbet_rbi?",
        |n| n.ext_ci(".rbi"),
        generated_sorbet_rbi
    ),
    rule!(
        "generated_mysql_view_definition_format?",
        |n| n.ext_ci(".frm"),
        generated_mysql_view_definition_format
    ),
];

/// Whether some content rule is about this file (its extension, or the name
/// `ppport.h`). When this is false [`is_generated_content`] never needs the
/// content, so a caller can skip reading the blob.
pub fn may_be_generated_by_content(path: &str) -> bool {
    let n = Name::new(path);
    CONTENT_RULES.iter().any(|r| (r.applies)(&n))
}

/// `minified_files?`: average line length (integer division) over 110.
fn minified_files(l: &Lines) -> bool {
    let all = l.all();
    !all.is_empty() && all.iter().map(|x| x.len()).sum::<usize>() / all.len() > 110
}

/// `has_source_map?`: one of the last 2 lines is a source map reference.
fn has_source_map(l: &Lines) -> bool {
    l.last(2)
        .iter()
        .any(|line| re!(r"^/[*/][#@] source(?:Mapping)?URL|sourceURL=").is_match(line))
}

/// `source_map?` (the part that reads the first line; the name half is a path
/// rule).
fn source_map_content(l: &Lines) -> bool {
    l.get(0).is_some_and(|first| {
        re!(r#"^\{"version":\d+,"#).is_match(first)
            || re!(r"^/\*\* Begin line maps\. \*\*/\{").is_match(first)
    })
}

/// `compiled_coffeescript?`
fn compiled_coffeescript(l: &Lines) -> bool {
    if l.get(0)
        .is_some_and(|f| re!(r"^// Generated by ").is_match(f))
    {
        return true;
    }
    if l.get(0) == Some(b"(function() {".as_slice())
        && l.nth_from_end(2) == Some(b"}).call(this);".as_slice())
        && l.nth_from_end(1) == Some(b"".as_slice())
    {
        let mut score = 0;
        for line in l.all() {
            if contains(line, "var ") {
                // Underscored temp vars are likely to be Coffee.
                score += re!(r"(_fn|_i|_len|_ref|_results)").find_iter(line).count();
                // bind and extend functions are very Coffee specific.
                score += 3 * re!(r"(__bind|__extends|__hasProp|__indexOf|__slice)")
                    .find_iter(line)
                    .count();
            }
        }
        score >= 3
    } else {
        false
    }
}

/// `generated_parser?` (PEG.js): the first 5 lines joined without a separator.
fn generated_parser(l: &Lines) -> bool {
    let joined: Vec<u8> = l.first(5).concat();
    re!(r"^(?:[^/]|/[^*])*/\*(?:[^*]|\*[^/])*Generated by PEG.js").is_match(&joined)
}

/// `generated_net_docfile?`
fn generated_net_docfile(l: &Lines) -> bool {
    l.count() > 3 && l.has(1, "<doc>") && l.has(2, "<assembly>") && {
        l.nth_from_end(2).is_some_and(|x| contains(x, "</doc>"))
    }
}

/// `generated_postscript?`
fn generated_postscript(l: &Lines) -> bool {
    // Type 1 / Type 42 fonts: hex streams after `eexec` / `/sfnts`.
    if re!(r"^\s*(?:currentfile eexec\s+|/sfnts\s+\[\s<)").is_match(l.data) {
        return true;
    }
    let Some(creator) = l.first(10).iter().find(|x| x.starts_with(b"%%Creator: ")) else {
        return false;
    };
    if re!(r"[0-9]|draw|mpage|ImageMagick|inkscape|MATLAB").is_match(creator)
        || re!(r"PCBNEW|pnmtops|\(Unknown\)|Serif Affinity|Filterimage -tops").is_match(creator)
    {
        return true;
    }
    // EAGLE writes no version number but prepends its name to `%%Title`.
    contains(creator, "EAGLE")
        && l.first(5)
            .iter()
            .any(|x| x.starts_with(b"%%Title: EAGLE Drawing "))
}

/// `generated_go?`
fn generated_go(l: &Lines) -> bool {
    l.count() > 1
        && l.first(40)
            .iter()
            .any(|x| x.starts_with(b"// Code generated "))
}

/// `generated_protocol_buffer_from_go?`
fn generated_protocol_buffer_from_go(l: &Lines) -> bool {
    l.count() > 1 && l.first_have(20, "This file was autogenerated by go-to-protobuf")
}

/// `generated_protocol_buffer?`
fn generated_protocol_buffer(l: &Lines) -> bool {
    l.count() > 1
        && l.first_have(
            3,
            "Generated by the protocol buffer compiler.  DO NOT EDIT!",
        )
}

/// `generated_javascript_protocol_buffer?`
fn generated_javascript_protocol_buffer(l: &Lines) -> bool {
    l.count() > 6 && l.has(5, "GENERATED CODE -- DO NOT EDIT!")
}

/// `generated_typescript_protocol_buffer?`
fn generated_typescript_protocol_buffer(l: &Lines) -> bool {
    l.count() > 4 && l.has(0, "Code generated by protoc-gen-ts_proto. DO NOT EDIT.")
}

/// `generated_twirp_ruby?`
fn generated_twirp_ruby(l: &Lines) -> bool {
    l.count() > 1
        && l.first(3).iter().any(|x| {
            contains(x, "Code generated by protoc-gen-twirp_ruby") && contains(x, "DO NOT EDIT.")
        })
}

/// `generated_apache_thrift?` (no line count condition)
fn generated_apache_thrift(l: &Lines) -> bool {
    l.first_have(6, "Autogenerated by Thrift Compiler")
}

/// `generated_jni_header?`
fn generated_jni_header(l: &Lines) -> bool {
    l.count() > 2
        && l.has(0, "/* DO NOT EDIT THIS FILE - it is machine generated */")
        && l.has(1, "#include <jni.h>")
}

/// `vcr_cassette?`
fn vcr_cassette(l: &Lines) -> bool {
    l.count() > 2
        && l.nth_from_end(2)
            .is_some_and(|x| contains(x, "recorded_with: VCR"))
}

/// `generated_antlr?`
fn generated_antlr(l: &Lines) -> bool {
    l.count() > 2 && l.has(1, "generated by Xtest")
}

/// `compiled_cython_file?`
fn compiled_cython_file(l: &Lines) -> bool {
    l.count() > 1 && l.has(0, "Generated by Cython")
}

/// `generated_module?`
fn generated_module(l: &Lines) -> bool {
    l.count() > 1 && (l.has(0, "PCBNEW-LibModule-V") || l.has(0, "GFORTRAN module version '"))
}

/// `generated_unity3d_meta?`
fn generated_unity3d_meta(l: &Lines) -> bool {
    l.count() > 1 && l.has(0, "fileFormatVersion: ")
}

/// `generated_racc?`
fn generated_racc(l: &Lines) -> bool {
    l.count() > 2 && l.starts(2, "# This file is automatically generated by Racc")
}

/// `generated_jflex?`
fn generated_jflex(l: &Lines) -> bool {
    l.count() > 1 && l.starts(0, "/* The following code was generated by JFlex ")
}

/// `generated_grammarkit?`
fn generated_grammarkit(l: &Lines) -> bool {
    l.count() > 1
        && l.starts(
            0,
            "// This is a generated file. Not intended for manual editing.",
        )
}

/// `generated_roxygen2?`
fn generated_roxygen2(l: &Lines) -> bool {
    l.count() > 1 && l.has(0, "% Generated by roxygen2: do not edit by hand")
}

/// `generated_jison?`
fn generated_jison(l: &Lines) -> bool {
    l.count() > 1
        && (l.starts(0, "/* parser generated by jison ")
            || l.starts(0, "/* generated by jison-lex "))
}

/// `generated_grpc_cpp?`
fn generated_grpc_cpp(l: &Lines) -> bool {
    l.count() > 1 && l.starts(0, "// Generated by the gRPC")
}

/// `generated_dart?`
fn generated_dart(l: &Lines) -> bool {
    l.count() > 1
        && l.first(3)
            .iter()
            .any(|x| re!(r"(?i)generated code\W{2,3}do not modify").is_match(x))
}

/// `generated_perl_ppport_header?` (the name half is [`CONTENT_RULES`]' guard)
fn generated_perl_ppport_header(l: &Lines) -> bool {
    l.count() > 10 && l.has(8, "Automatically created by Devel::PPPort")
}

/// `generated_gamemakerstudio?`
fn generated_gamemakerstudio(l: &Lines) -> bool {
    if l.count() <= 3 {
        return false;
    }
    let joined: Vec<u8> = l.first(3).concat();
    re!(r"^\s*[{\[]").is_match(&joined)
        || l.get(0)
            .is_some_and(|f| re!(r"^\d\.\d\.\d.+\|\{").is_match(f))
}

/// `generated_gimp?`
fn generated_gimp(l: &Lines) -> bool {
    l.get(0).is_some_and(|f| {
        re!(r"^/\* GIMP [a-zA-Z0-9\- ]+ C-Source image dump \(.+?\.c\) \*/").is_match(f)
            || re!(r"^/\*  GIMP header image file format \([a-zA-Z0-9\- ]+\): .+?\.h  \*/")
                .is_match(f)
    })
}

/// `generated_visualstudio6?`
fn generated_visualstudio6(l: &Lines) -> bool {
    l.first_have(3, "# Microsoft Developer Studio Generated Build File")
}

/// `generated_haxe?`
fn generated_haxe(l: &Lines) -> bool {
    l.first_have(3, "Generated by Haxe")
}

/// `generated_html?`
fn generated_html(l: &Lines) -> bool {
    if l.count() <= 1 {
        return false;
    }
    // Pkgdown
    if l.first(2)
        .iter()
        .any(|x| contains(x, "<!-- Generated by pkgdown: do not edit by hand -->"))
    {
        return true;
    }
    // Mandoc
    if l.count() > 2 && l.starts(2, "<!-- This is an automatically generated file.") {
        return true;
    }
    // Doxygen
    let head = l.first(31);
    if head
        .iter()
        .any(|x| re!(r"(?i)<!--\s+Generated by Doxygen\s+[.0-9]+\s*-->").is_match(x))
    {
        return true;
    }
    // <meta name="generator" content="..." />
    let joined = head.join(&b' ');
    re!(r"(?i)<meta(\s+[^>]+)>")
        .captures_iter(&joined)
        .any(|cap| html_meta_is_generator(&cap[1]))
}

/// `extract_html_meta` + the generator check of `generated_html?` for one
/// `<meta ...>` tag's attribute text.
fn html_meta_is_generator(attrs: &[u8]) -> bool {
    // `.sub(/\/\Z/, "").strip`
    let mut s = attrs.strip_suffix(b"/").unwrap_or(attrs);
    while let [first, rest @ ..] = s {
        if first.is_ascii_whitespace() || *first == 0x0b {
            s = rest;
        } else {
            break;
        }
    }
    while let [rest @ .., last] = s {
        if last.is_ascii_whitespace() || *last == 0x0b || *last == 0 {
            s = rest;
        } else {
            break;
        }
    }
    // The `(?<=^|\s)` lookbehind is a consumed `(?:^|\s)` here; no attribute
    // match ends in whitespace, so it comes to the same.
    let attr_re = re!(r#"(?i)(?:^|\s)(name|content|value)\s*=\s*("[^"]+"|'[^']+'|[^\s"']+)"#);
    let mut name: Option<&[u8]> = None;
    let mut content: Option<&[u8]> = None;
    let mut value: Option<&[u8]> = None;
    for cap in attr_re.captures_iter(s) {
        let mut val = cap.get(2).map_or(&[][..], |m| m.as_bytes());
        if matches!(val.first(), Some(b'"' | b'\'')) {
            val = &val[1..];
        }
        if matches!(val.last(), Some(b'"' | b'\'')) {
            val = &val[..val.len() - 1];
        }
        let slot = match cap[1].to_ascii_lowercase().as_slice() {
            b"name" => &mut name,
            b"content" => &mut content,
            _ => &mut value,
        };
        // `.to_h`: a later attribute of the same name wins.
        *slot = Some(val);
    }
    name.is_some_and(|n| n.eq_ignore_ascii_case(b"generator"))
        && [content, value].into_iter().flatten().any(|cv| {
            re!(r"(?i)^(org\s+mode|j?latex2html|groff|makeinfo|texi2html|ronn)\b").is_match(cv)
        })
}

/// `generated_jooq?`
fn generated_jooq(l: &Lines) -> bool {
    l.first_have(2, "This file is generated by jOOQ.")
}

/// `generated_sorbet_rbi?`
fn generated_sorbet_rbi(l: &Lines) -> bool {
    l.count() >= 5
        && l.starts(0, "# typed:")
        && l.has(2, "DO NOT EDIT MANUALLY")
        && l.get(4).is_some_and(|x| {
            re!(r"^# Please (run|instead update this file by running) `bin/tapioca").is_match(x)
        })
}

/// `generated_mysql_view_definition_format?`
fn generated_mysql_view_definition_format(l: &Lines) -> bool {
    l.has(0, "TYPE=VIEW")
}

/// The name of the first content rule that makes `path`/`content` generated
/// (path rules not included).
pub fn content_rule(path: &str, content: &[u8]) -> Option<&'static str> {
    let n = Name::new(path);
    let mut lines: Option<Lines> = None;
    for r in CONTENT_RULES {
        if (r.applies)(&n) {
            let lines =
                lines.get_or_insert_with(|| Lines::new(&content[..content.len().min(MAX_SIZE)]));
            if (r.check)(lines) {
                return Some(r.name);
            }
        }
    }
    None
}

/// What can be said about a file before any blob is read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// Decided: the attribute, or the path rules, or no rule is about the file.
    Decided(bool),
    /// Unspecified attribute, the path does not decide, and a content rule is
    /// about the file: only [`content_rule`] on the judged side can tell.
    NeedsContent,
}

/// The order every caller that avoids reading blobs follows (docs/design.md
/// §23): the attribute (`Some(v)` is `v`), then [`is_generated_path`], then
/// [`may_be_generated_by_content`]; anything else is not generated.
pub fn decide_without_content(path: &str, attr: Option<bool>) -> Decision {
    match attr {
        Some(v) => Decision::Decided(v),
        None if is_generated_path(path) => Decision::Decided(true),
        None if may_be_generated_by_content(path) => Decision::NeedsContent,
        None => Decision::Decided(false),
    }
}

/// Whether `path`/`content` is generated by Linguist's rules or serpiff's
/// lock files (docs/design.md §23), ignoring `.gitattributes`. `content` is
/// the bytes of whichever side the caller decided to judge by (head, or base
/// for a deleted file); `None` (no such side) only leaves the path rules. Only
/// the first [`MAX_SIZE`] bytes are ever inspected, so this is cheap on a huge
/// blob, and the content rules are run only for a file they are about.
pub fn is_generated_content(path: &str, content: Option<&[u8]>) -> bool {
    if is_generated_path(path) {
        return true;
    }
    content.is_some_and(|c| content_rule(path, c).is_some())
}

/// Whether a file is generated: the `linguist-generated` attribute
/// (`Some(true)` generated, `Some(false)` not, any extension, with or without
/// content) wins over the path and content rules; `None` (unspecified) falls
/// back to [`is_generated_content`]. Same precedence as Linguist's
/// `LazyBlob#generated?`.
pub fn is_generated(path: &str, content: Option<&[u8]>, attr: Option<bool>) -> bool {
    attr.unwrap_or_else(|| is_generated_content(path, content))
}

/// [`is_generated`] on the side docs/design.md §23 says to judge by:
/// `head`, or `base` when there is no head (a deleted file). `attr` is the
/// attribute of that same side's commit.
pub fn is_generated_change(
    path: &str,
    base: Option<&[u8]>,
    head: Option<&[u8]>,
    attr: Option<bool>,
) -> bool {
    is_generated(path, head.or(base), attr)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HDR: &str = "// Code generated by protoc-gen-go. DO NOT EDIT.\n";

    #[test]
    fn header_on_the_first_line_of_a_go_file_is_generated() {
        let src = format!("{HDR}package x\n");
        assert!(is_generated_content("a.go", Some(src.as_bytes())));
    }

    #[test]
    fn a_file_needs_a_newline_to_be_generated() {
        assert!(!is_generated_content(
            "a.go",
            Some(b"// Code generated by x. DO NOT EDIT.")
        ));
        // Linguist counts the (empty) text after a trailing newline as a line.
        assert!(is_generated_content(
            "a.go",
            Some(b"// Code generated by x. DO NOT EDIT.\n")
        ));
        assert!(is_generated_content(
            "a.go",
            Some(b"// Code generated by x.\npackage x")
        ));
    }

    #[test]
    fn the_header_is_recognised_up_to_line_40_and_not_at_41() {
        let filler = "// filler\n".repeat(39);
        let at_40 = format!("{filler}{HDR}package x\n");
        assert!(is_generated_content("a.go", Some(at_40.as_bytes())));
        let filler = "// filler\n".repeat(40);
        let at_41 = format!("{filler}{HDR}package x\n");
        assert!(!is_generated_content("a.go", Some(at_41.as_bytes())));
    }

    #[test]
    fn only_go_files_qualify() {
        let src = format!("{HDR}package x\n");
        assert!(!is_generated_content("a.rs", Some(src.as_bytes())));
        assert!(!is_generated_content("a.go.txt", Some(src.as_bytes())));
        assert!(!is_generated_content("go", Some(src.as_bytes())));
    }

    #[test]
    fn the_header_needs_the_exact_prefix() {
        assert!(!is_generated_content(
            "a.go",
            Some(b"//Code generated by x\npackage x\n")
        ));
        assert!(!is_generated_content(
            "a.go",
            Some(b"// code generated by x\npackage x\n")
        ));
        assert!(!is_generated_content(
            "a.go",
            Some(b"// Code generated\npackage x\n")
        ));
        // Not at the start of the line.
        assert!(!is_generated_content(
            "a.go",
            Some(b" // Code generated by x\npackage x\n")
        ));
    }

    #[test]
    fn a_missing_side_is_not_generated_and_head_wins_over_base() {
        assert!(!is_generated_content("a.go", None));
        let gen_src = format!("{HDR}package x\n");
        let plain = b"package x\nvar A = 1\n";
        // Deleted (no head): judged by base.
        assert!(is_generated_change(
            "a.go",
            Some(gen_src.as_bytes()),
            None,
            None
        ));
        // Head present: base is ignored, both ways.
        assert!(!is_generated_change(
            "a.go",
            Some(gen_src.as_bytes()),
            Some(plain),
            None
        ));
        assert!(is_generated_change(
            "a.go",
            Some(plain),
            Some(gen_src.as_bytes()),
            None
        ));
    }

    #[test]
    fn crlf_line_endings_and_non_utf8_bytes_are_tolerated() {
        assert!(is_generated_content(
            "a.go",
            Some(b"// Code generated by x. DO NOT EDIT.\r\npackage x\r\n")
        ));
        assert!(is_generated_content(
            "a.go",
            Some(b"\xff\xfe\n// Code generated by x\n")
        ));
    }

    #[test]
    fn the_attribute_wins_over_the_content() {
        let src = format!("{HDR}package x\n");
        // Set: generated whatever the extension, even with no content.
        assert!(is_generated("a.rs", Some(b"fn main() {}\n"), Some(true)));
        assert!(is_generated("img.png", None, Some(true)));
        assert!(is_generated("a.go", Some(b"package x\n"), Some(true)));
        // Unset / false: not generated even with the Go header.
        assert!(!is_generated("a.go", Some(src.as_bytes()), Some(false)));
        // Unspecified: the content decides.
        assert!(is_generated("a.go", Some(src.as_bytes()), None));
        assert!(!is_generated("a.rs", Some(src.as_bytes()), None));
        // The change form judges head, or base for a deleted file.
        assert!(is_generated_change("a.rs", Some(b"x"), None, Some(true)));
        assert!(!is_generated_change(
            "a.go",
            None,
            Some(src.as_bytes()),
            Some(false)
        ));
    }

    // ---- #321: Linguist's other rules ----

    fn g(path: &str, content: &str) -> bool {
        is_generated_content(path, Some(content.as_bytes()))
    }

    #[test]
    fn extname_follows_ruby_file_extname() {
        assert_eq!(extname("a/b/c.rb"), ".rb");
        assert_eq!(extname("a.tar.gz"), ".gz");
        assert_eq!(extname("Makefile"), "");
        assert_eq!(extname(".babelrc"), "");
        assert_eq!(extname("dir/.babelrc"), "");
        assert_eq!(extname(".a.b"), ".b");
        assert_eq!(extname("..rc"), "");
        assert_eq!(extname("foo."), ".");
        assert_eq!(extname("a.d/file"), "");
        assert_eq!(extname("x/.pnp.js"), ".js");
    }

    #[test]
    fn path_rules_name_the_linguist_rule() {
        let cases: &[(&str, &str)] = &[
            ("Dummy/foo.xcuserstate", "xcode_file?"),
            ("a/b.nib", "xcode_file?"),
            ("foo.xcworkspacedata", "xcode_file?"),
            ("a/.idea/workspace.xml", "intellij_file?"),
            (".idea/x", "intellij_file?"),
            ("Pods/Pods.xcodeproj", "cocoapods?"),
            ("Dummy/Pods/SwiftDependency/foo.swift", "cocoapods?"),
            ("Carthage/Build/iOS/Dependency.framework", "carthage_build?"),
            ("src/Carthage/Build/.Dependency.version", "carthage_build?"),
            (
                "Javascript/__generated__/App_user.graphql.js",
                "generated_graphql_relay?",
            ),
            ("Dummy/foo.Designer.cs", "generated_net_designer_file?"),
            ("Dummy/foo.designer.vb", "generated_net_designer_file?"),
            (
                "Features/BindingCulture.feature.cs",
                "generated_net_specflow_feature_file?",
            ),
            ("JSON/composer.lock", "composer_lock?"),
            ("Cargo.lock", "cargo_lock?"),
            // Linguist does not anchor the end.
            ("docs/Cargo.lock.md", "cargo_lock?"),
            ("TOML/filenames/Cargo.toml.orig", "cargo_orig?"),
            ("deno.lock", "deno_lock?"),
            ("a/flake.lock", "flake_lock?"),
            ("MODULE.bazel.lock", "bazel_lock?"),
            ("Dummy/node_modules/foo.js", "node_modules?"),
            ("go/vendor/github.com/foo.go", "go_vendor?"),
            ("vendor/github.com", "go_vendor?"),
            ("vendor/x.io/y", "go_vendor?"),
            ("a.nib", "xcode_file?"),
            ("go/vendor/golang.org/src/foo.c", "go_vendor?"),
            ("go/vendor/gopkg.in/some/nested/path/foo.go", "go_vendor?"),
            ("vendor/a-b.example.io/x", "go_vendor?"),
            ("Gopkg.lock", "go_lock?"),
            ("glide.lock", "go_lock?"),
            ("JSON/filenames/Package.resolved", "package_resolved?"),
            ("poetry.lock", "poetry_lock?"),
            ("pdm.lock", "pdm_lock?"),
            ("uv.lock", "uv_lock?"),
            ("pixi.lock", "pixi_lock?"),
            ("esy.lock", "esy_lock?"),
            ("x/foo.esy.lock", "esy_lock?"),
            (
                "Dummy/npm-shrinkwrap.json",
                "npm_shrinkwrap_or_package_lock?",
            ),
            ("Dummy/package-lock.json", "npm_shrinkwrap_or_package_lock?"),
            ("Dummy/pnpm-lock.yaml", "pnpm_lock?"),
            ("bun.lock", "bun_lock?"),
            ("bun.lockb", "bun_lock?"),
            ("a/.terraform.lock.hcl", "terraform_lock?"),
            (".pnp.js", "generated_yarn_plugnplay?"),
            (".pnp.loader.mjs", "generated_yarn_plugnplay?"),
            ("sub/.pnp.cjs", "generated_yarn_plugnplay?"),
            ("Godeps/Godeps.json", "godeps?"),
            ("C/exception.zep.c", "generated_by_zephir?"),
            ("PHP/exception.zep.php", "generated_by_zephir?"),
            ("htmlcov/index.html", "htmlcov?"),
            ("Dummy/htmlcov/style.css", "htmlcov?"),
            ("Dummy/Pipfile.lock", "pipenv_lock?"),
            ("gradlew", "gradle_wrapper?"),
            ("Batchfile/GRADLEW.BAT", "gradle_wrapper?"),
            ("mvnw", "maven_wrapper?"),
            ("a/mvnw.cmd", "maven_wrapper?"),
            ("mise.lock", "mise_lock?"),
            ("mise.test.local.lock", "mise_lock?"),
            (".secrets.baseline", "secrets_baseline?"),
            ("Manifest.toml", "julia_manifest?"),
            ("JuliaManifest-v1.12.toml", "julia_manifest?"),
            ("src/Foo_TLB.pas", "generated_pascal_tlb?"),
            (
                ".sqlx/query-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.json",
                "generated_sqlx_query?",
            ),
            ("Data/bootstrap.css.map", "source_map?"),
            ("Generated/linked.CSS.MAP", "source_map?"),
            ("app.js.map", "source_map?"),
        ];
        for (path, rule) in cases {
            assert_eq!(path_rule(path), Some(*rule), "{path}");
            assert!(is_generated_path(path), "{path}");
            assert!(is_generated_content(path, None), "{path}");
        }
    }

    #[test]
    fn path_rules_do_not_match_near_misses() {
        for path in [
            "src/main.rs",
            "README.md",
            "idea/x",
            "x.idea/y",
            "MyPods/x.swift",
            "Carthage/Checkouts/x",
            "src/generated/x.js",
            "foo.designer.rs",
            "foo.feature.csx",
            "go/vendor/github/foo.go",
            "go/vendor/-a.com/foo.go",
            "go/vendor/a-.com/foo.go",
            "x/flake.lock.bak",
            "MODULE.bazel.lock.bak",
            "xbun.lock",
            "foo.pnp.js",
            "a/.pnp",
            "zep.c",
            "foo.zep.rs",
            "myhtmlcov/index.html",
            "mygradlew",
            "gradlew.sh",
            "mise.lock.bak",
            "xmise.lock",
            "Manifest.json",
            "foo.map",
            "foo.js.map.txt",
            "Jest Snapshot/css.test.tsx.snap",
            ".sqlx/query-short.json",
            "package.json",
            "notes/yarn.lock.txt",
            "xgo.sum",
            "go.sum.bak",
            "a/ppport.h",
        ] {
            assert!(!is_generated_path(path), "{path}");
        }
    }

    #[test]
    fn linguist_rules_are_not_anchored_but_serpiffs_additions_are() {
        // Linguist: `Cargo\.lock` anywhere in the name.
        assert!(is_generated_path("docs/Cargo.lock.md"));
        assert!(is_generated_path("x/Cargo.lock.bak"));
        assert!(is_generated_path("a/poetry.lock.txt"));
        // serpiff's: the last element must be the whole name.
        assert!(is_generated_path("yarn.lock"));
        assert!(is_generated_path("web/yarn.lock"));
        assert!(!is_generated_path("notes/yarn.lock.txt"));
        assert!(!is_generated_path("yarn.lock/readme"));
        assert!(!is_generated_path("myyarn.lock"));
    }

    #[test]
    fn serpiffs_extra_lock_files() {
        for name in SERPIFF_LOCK_FILES {
            assert!(is_generated_path(name), "{name}");
            assert!(is_generated_path(&format!("deep/dir/{name}")), "{name}");
            assert_eq!(path_rule(name), Some("serpiff:lock_file"), "{name}");
            assert!(!is_generated_path(&format!("{name}.txt")), "{name}");
        }
        assert!(is_generated("go.sum", None, None));
        assert!(!is_generated("go.sum", None, Some(false)));
    }

    #[test]
    fn path_rules_judge_without_content_and_ignore_it() {
        assert!(is_generated_change(
            "package-lock.json",
            None,
            Some(b"{}"),
            None
        ));
        assert!(is_generated_change(
            "package-lock.json",
            Some(b"x"),
            None,
            None
        ));
        assert!(!is_generated("package-lock.json", Some(b"{}"), Some(false)));
    }

    #[test]
    fn minified_average_line_length_boundary() {
        let l110 = "x".repeat(110);
        let l111 = "x".repeat(111);
        assert!(!g("a.js", &l110));
        assert!(g("a.js", &l111));
        assert!(g("a.css", &l111));
        assert!(g("a.JS", &l111));
        assert!(g("a.Css", &l111));
        // Integer division: two lines of 110 + 111 -> 110.
        assert!(!g("a.js", &format!("{l110}\n{l111}")));
        // 111 + 111 = 222 / 2 = 111; a trailing newline adds an empty line.
        assert!(g("a.js", &format!("{l111}\n{l111}")));
        assert!(!g("a.js", &format!("{l111}\n")));
        // Other extensions and empty data are not minified.
        assert!(!g("a.txt", &l111));
        assert!(!g("a.jsx", &l111));
        assert!(!g("a.js", ""));
        // Byte length, not characters.
        assert!(g("a.js", &"é".repeat(56)));
    }

    #[test]
    fn source_map_reference_in_the_last_two_lines() {
        assert!(g("a.js", "var a = 1;\n//# sourceMappingURL=a.js.map\n"));
        assert!(g("a.js", "var a = 1;\n//# sourceMappingURL=a.js.map"));
        assert!(g("a.js", "var a = 1;\n//@ sourceURL=foo.js\n"));
        assert!(g("a.css", "a{}\n/*# sourceMappingURL=a.css.map */\n"));
        assert!(g("a.js", "var a;\n/* sourceURL=x */\n"));
        assert!(g("a.js", "var a = 1;\nx //# sourceURL=foo\n"));
        // Not in the last two lines.
        assert!(!g(
            "a.js",
            "//# sourceMappingURL=a.js.map\nvar a;\nvar b;\n"
        ));
        // Not at the start of a line.
        assert!(!g("a.js", "var a;\n var b; //# sourceMappingURL=x\n"));
        assert!(!g("a.txt", "x\n//# sourceMappingURL=a.js.map\n"));
    }

    #[test]
    fn source_map_reference_beyond_the_judged_size_is_not_seen() {
        let tail = "//# sourceMappingURL=a.js.map\n";
        let mut within = String::from("var a;\n");
        within.push_str(&"// filler\n".repeat((MAX_SIZE - 7 - tail.len() - 100) / 10));
        within.push_str(tail);
        assert!(within.len() <= MAX_SIZE);
        assert!(g("a.js", &within));

        let mut beyond = String::from("var a;\n");
        beyond.push_str(&"// filler\n".repeat(MAX_SIZE / 10));
        beyond.push_str(tail);
        assert!(beyond.len() > MAX_SIZE);
        assert!(!g("a.js", &beyond));
        // The measured shape: `//# sourceMappingURL` ending exactly at byte
        // 512,000 is seen; one byte further is cut.
        assert_eq!(MAX_SIZE, 512_000);
        let at_limit = format!("{}//# sourceMappingURL=a.js.map\n", "//\n".repeat(170_660));
        assert_eq!(at_limit.find("//# source"), Some(MAX_SIZE - 20));
        assert!(g("a.js", &at_limit));
        let over = format!("\n{at_limit}");
        assert!(!g("a.js", &over));
        // A rule that reads the head still works on a huge file.
        let go = format!("// Code generated by x.\n{}", "x\n".repeat(MAX_SIZE));
        assert!(g("a.go", &go));
    }

    #[test]
    fn source_map_content_by_first_line() {
        assert!(g("x.map", "{\"version\":3,\"sources\":[]}"));
        assert!(g("x.MAP", "{\"version\":2,\n"));
        assert!(g("x.map", "/** Begin line maps. **/{ \"file\" : 1 }"));
        assert!(!g("x.map", "{\"file\":\"a\",\"version\":3}"));
        assert!(!g("x.map", " {\"version\":3,"));
        assert!(!g("x.json", "{\"version\":3,\"sources\":[]}"));
        assert!(!g("x.map", ""));
    }

    #[test]
    fn coffeescript_output() {
        assert!(g(
            "a.js",
            "// Generated by CoffeeScript 1.6.3\n(function() {\n}).call(this);\n"
        ));
        assert!(!g("a.js", " // Generated by CoffeeScript\nvar a;\n"));
        let body = |vars: &str| format!("(function() {{\n  {vars}\n}}).call(this);\n");
        assert!(g("a.js", &body("var _i, _len, _ref;")));
        assert!(g("a.js", &body("var __bind = 1;")));
        assert!(!g("a.js", &body("var _i, _len;")));
        assert!(!g("a.js", &body("_i, _len, _ref;")));
        // No module closure: no score is taken.
        assert!(!g("a.js", "var _i, _len, _ref;\nx\n"));
        // Needs the blank last line.
        assert!(!g("a.js", "(function() {\n  var __bind;\n}).call(this);"));
        // `__indexOf` also holds `_i` (Linguist counts both).
        assert!(g("a.js", &body("var __indexOf = 1;")));
        assert!(!g("a.JS", &body("var __bind = 1;")));
    }

    #[test]
    fn pegjs_parser() {
        assert!(g(
            "p.js",
            "/*\n * Generated by PEG.js 0.7.0.\n */\nvar x;\n"
        ));
        assert!(g("p.js", "// hi\n/* Generated by PEG.js */\n"));
        // Only the first five lines count.
        let late = format!("{}/* Generated by PEG.js */\n", "x\n".repeat(5));
        assert!(!g("p.js", &late));
        // Not anchored to the start of the comment (Linguist's pattern is loose).
        assert!(g("p.js", "var a = 1; /* Generated by PEG.js */\n"));
        assert!(!g("p.ts", "/* Generated by PEG.js */\n"));
    }

    #[test]
    fn net_docfile() {
        let doc =
            "<?xml version=\"1.0\"?>\n<doc>\n<assembly>\n<name>x</name>\n</assembly>\n</doc>\n";
        assert!(g("A.xml", doc));
        assert!(g("A.XML", doc));
        assert!(!g("A.xml", "<?xml?>\n<doc>\n<assembly>\n"));
        assert!(!g("A.xml", "<?xml?>\n<root>\n<assembly>\n<n/>\n</doc>\n"));
        assert!(!g("A.xml", &doc.replace("</doc>\n", "</doc>")));
    }

    #[test]
    fn postscript() {
        assert!(g("a.pfa", "%!PS-AdobeFont\ncurrentfile eexec\n"));
        assert!(g("a.ps", "x\n  /sfnts [ <00>\n"));
        assert!(g("a.eps", "%!PS\n%%Creator: Inkscape 1.0\n"));
        assert!(g("a.ps", "%!PS\n%%Creator: dvips(k) 5.9\n"));
        assert!(g("a.ps", "%!PS\n%%Creator: ImageMagick\n"));
        assert!(g("a.ps", "%!PS\n%%Creator: (Unknown)\n"));
        assert!(g("a.ps", "%!PS\n%%Creator: Serif Affinity\n"));
        assert!(!g("a.ps", "%!PS\n%%Creator: Jane Doe\n"));
        assert!(!g("a.ps", "%!PS\n%%Title: x\n"));
        // Only the first 10 lines are searched for the creator.
        let late = format!("{}%%Creator: Inkscape 1.0\n", "%\n".repeat(10));
        assert!(!g("a.ps", &late));
        // EAGLE needs the creator and a `%%Title: EAGLE Drawing ` line in the first 5.
        assert!(!g("a.ps", "%!PS\n%%Creator: EAGLE\n"));
        assert!(g(
            "a.ps",
            "%!PS\n%%Creator: EAGLE\n%%Title: EAGLE Drawing x.sch\n"
        ));
        assert!(!g("a.ps", "%!PS\n%%Creator: EAGLE\n%%Title: Other\n"));
        let late = format!(
            "%!PS\n%%Creator: EAGLE\n{}%%Title: EAGLE Drawing x\n",
            "%\n".repeat(3)
        );
        assert!(!g("a.ps", &late));
        assert!(!g("a.PS", "%!PS\n%%Creator: Inkscape 1.0\n"));
    }

    #[test]
    fn protocol_buffer_and_friends() {
        assert!(g(
            "a.proto",
            "// x\n// This file was autogenerated by go-to-protobuf\n"
        ));
        assert!(!g(
            "a.proto",
            "// This file was autogenerated by go-to-protobuf"
        ));
        let pb = "# Generated by the protocol buffer compiler.  DO NOT EDIT!\nimport x\n";
        for ext in [".py", ".java", ".h", ".cc", ".cpp", ".m", ".rb", ".php"] {
            assert!(g(&format!("a{ext}"), pb), "{ext}");
        }
        assert!(!g("a.go.txt", pb));
        assert!(!g(
            "a.py",
            "x\n# Generated by the protocol buffer compiler. DO NOT EDIT!\n"
        ));
        assert!(!g("a.py", &format!("\n\n\n{pb}")));

        let js = "// GENERATED CODE -- DO NOT EDIT!\n";
        let js_file = format!("a\nb\nc\nd\ne\n{js}x\n");
        assert!(g("a.js", &js_file));
        assert!(!g("a.js", &format!("a\nb\nc\nd\ne\n{}", js.trim_end())));
        assert!(!g("a.js", &format!("a\nb\nc\nd\n{js}x\n")));

        let ts = "// Code generated by protoc-gen-ts_proto. DO NOT EDIT.\n// versions:\n//\n//\n";
        assert!(g("a.ts", ts));
        assert!(!g(
            "a.ts",
            "// Code generated by protoc-gen-ts_proto. DO NOT EDIT.\n//\n//\n"
        ));
        assert!(!g("a.js", ts));

        let twirp = "# Code generated by protoc-gen-twirp_ruby 1.14.1, DO NOT EDIT.\nx\n";
        assert!(g("a.rb", twirp));
        assert!(!g(
            "a.rb",
            "# Code generated by protoc-gen-twirp_ruby 1.14.1\nx\n"
        ));
        assert!(!g(
            "a.rb",
            "# Code generated by protoc-gen-twirp_ruby 1.14.1, DO NOT EDIT."
        ));

        assert!(g("a.cc", "// Autogenerated by Thrift Compiler (0.9)\n"));
        assert!(g(
            "a.go",
            "x\nx\nx\nx\nx\n// Autogenerated by Thrift Compiler\n"
        ));
        assert!(!g(
            "a.go",
            "x\nx\nx\nx\nx\nx\n// Autogenerated by Thrift Compiler\n"
        ));
        assert!(!g("a.c", "// Autogenerated by Thrift Compiler\n"));

        assert!(g(
            "a.h",
            "/* DO NOT EDIT THIS FILE - it is machine generated */\n#include <jni.h>\n/* x */\n"
        ));
        assert!(!g(
            "a.h",
            "/* DO NOT EDIT THIS FILE - it is machine generated */\n#include <jni.h>"
        ));
        assert!(!g(
            "a.c",
            "/* DO NOT EDIT THIS FILE - it is machine generated */\n#include <jni.h>\n/* x */\n"
        ));

        assert!(g("a.cpp", "// Generated by the gRPC C++ plugin.\nx\n"));
        assert!(g("a.hpp", "// Generated by the gRPC C++ plugin.\nx\n"));
        assert!(!g("a.cpp", "// Generated by the gRPC C++ plugin."));
        assert!(!g("a.cpp", "//Generated by the gRPC C++ plugin.\nx\n"));
    }

    #[test]
    fn go_and_data_files() {
        assert!(g("a.yml", "---\nx: 1\nrecorded_with: VCR 6.0\n"));
        assert!(!g("a.yml", "---\nx: 1\nrecorded_with: VCR 6.0"));
        assert!(!g("a.yml", "recorded_with: VCR 6.0\n"));
        assert!(g("a.g", "grammar X;\n// generated by Xtest\nx\n"));
        assert!(!g("a.g", "grammar X;\n// generated by Xtest"));
        assert!(g("a.c", "/* Generated by Cython 0.29 */\nx\n"));
        assert!(g("a.cpp", "/* Generated by Cython 0.29 */\nx\n"));
        assert!(!g("a.c", "/* Generated by Cython 0.29 */"));
        assert!(!g("a.h", "/* Generated by Cython 0.29 */\nx\n"));
        assert!(g("a.mod", "PCBNEW-LibModule-V1  2020\nx\n"));
        assert!(g(
            "a.mod",
            "GFORTRAN module version '14' created from x\nx\n"
        ));
        assert!(!g("a.mod", "module x\nx\n"));
        assert!(g("a.meta", "fileFormatVersion: 2\nguid: abc\n"));
        assert!(!g("a.meta", "fileFormatVersion: 2"));
        assert!(!g("a.META", "fileFormatVersion: 2\nguid: abc\n"));
        // `xcode_file?` compares the extension case-sensitively.
        assert!(!is_generated_path("a.NIB"));
        assert!(g(
            "a.rb",
            "# x\n#\n# This file is automatically generated by Racc 1.4\n"
        ));
        assert!(!g(
            "a.rb",
            "# This file is automatically generated by Racc 1.4\n#\n#\n"
        ));
        assert!(!g("a.rb", "#\n#\n"));
        assert!(g(
            "A.java",
            "/* The following code was generated by JFlex 1.7 on 2020 */\nx\n"
        ));
        assert!(g(
            "A.java",
            "// This is a generated file. Not intended for manual editing.\nx\n"
        ));
        assert!(!g(
            "A.java",
            "// This is a generated file. Not intended for manual editing."
        ));
        assert!(g(
            "a.Rd",
            "% Generated by roxygen2: do not edit by hand\nx\n"
        ));
        assert!(!g(
            "a.rd",
            "% Generated by roxygen2: do not edit by hand\nx\n"
        ));
        assert!(g("a.js", "/* parser generated by jison 0.4.18 */\nx\n"));
        assert!(g("a.js", "/* generated by jison-lex 0.3.4 */\nx\n"));
        assert!(!g("a.js", "/* parser generated by jison 0.4.18 */"));
        assert!(g(
            "a.dsp",
            "# x\n# Microsoft Developer Studio Generated Build File, Format 6.00\n"
        ));
        assert!(g(
            "a.DSP",
            "# Microsoft Developer Studio Generated Build File\n"
        ));
        assert!(!g(
            "a.dsp",
            "\n\n\n# Microsoft Developer Studio Generated Build File\n"
        ));
        assert!(g("A.java", "x\n// This file is generated by jOOQ.\n"));
        assert!(g("A.JAVA", "// This file is generated by jOOQ.\n"));
        assert!(!g("A.java", "x\nx\n// This file is generated by jOOQ.\n"));
        assert!(g("a.frm", "TYPE=VIEW\nquery=x\n"));
        assert!(g("a.FRM", "TYPE=VIEW"));
        assert!(!g("a.frm", "TYPE=TABLE\n"));
        assert!(!g("a.frm", ""));
    }

    #[test]
    fn dart_haxe_gimp_gamemaker() {
        assert!(g("a.dart", "// Generated code. Do not modify.\nx\n"));
        assert!(g(
            "a.dart",
            "x\n// GENERATED CODE - DO NOT MODIFY BY HAND\n"
        ));
        assert!(g("a.dart", "// GENERATED CODE - DO NOT MODIFY\nx\n"));
        assert!(!g("a.dart", "// generated code, do not edit\nx\n"));
        assert!(!g("a.dart", "x\nx\nx\n// Generated code. Do not modify.\n"));
        assert!(!g("a.dart", "// Generated code. Do not modify."));

        for ext in [".js", ".py", ".lua", ".cpp", ".h", ".java", ".cs", ".php"] {
            assert!(
                g(&format!("a{ext}"), "x\n// Generated by Haxe 4.0\n"),
                "{ext}"
            );
        }
        assert!(!g("a.go.txt", "// Generated by Haxe 4.0\n"));
        assert!(!g("a.js", "x\nx\nx\n// Generated by Haxe 4.0\n"));

        assert!(g("a.c", "/* GIMP RGB C-Source image dump (x.c) */\nx\n"));
        assert!(g(
            "a.h",
            "/*  GIMP header image file format (RGB): x.h  */\nx\n"
        ));
        assert!(g("a.c", "/* GIMP RGB C-Source image dump (x.c) */"));
        assert!(!g("a.c", "x\n/* GIMP RGB C-Source image dump (x.c) */\n"));
        assert!(!g("a.c", "/* GIMP RGB C-Source image dump (x.h) */\n"));

        let yy = "{\n  \"a\": 1,\n  \"b\": 2,\n}\n";
        assert!(g("a.yy", yy));
        assert!(g("a.yyp", "[\n1\n2\n3\n"));
        assert!(g("a.yy", "1.2.3 xyz|{\nx\ny\nz\n"));
        assert!(!g("a.yy", "{\n  \"a\": 1,\n  \"b\": 2"));
        assert!(!g("a.yy", "x\ny\nz\nw\n"));
        assert!(!g("a.json", yy));
    }

    #[test]
    fn ppport_header() {
        let mut lines: Vec<String> = (0..12).map(|i| format!("line {i}")).collect();
        lines[8] = "Automatically created by Devel::PPPort 3.68".into();
        let file = lines.join("\n");
        assert!(g("ppport.h", &file));
        assert!(g("xs/ppport.h", &file));
        assert!(g("foo_ppport.h", &file));
        assert!(!g("ppport.hh", &file));
        assert!(!g("ppport.c", &file));
        // Not enough lines (needs more than 10), or not the ninth line.
        assert!(!g("ppport.h", &lines[..10].join("\n")));
        assert!(g("ppport.h", &lines[..11].join("\n")));
        lines.swap(8, 7);
        assert!(!g("ppport.h", &lines.join("\n")));
        assert!(may_be_generated_by_content("ppport.h"));
    }

    #[test]
    fn html_rules() {
        let html = |head: &str| format!("<!DOCTYPE html>\n<html>\n<head>\n{head}\n</head>\n");
        assert!(g(
            "a.html",
            "<!-- Generated by pkgdown: do not edit by hand -->\nx\n"
        ));
        assert!(g(
            "a.html",
            "x\n<!-- Generated by pkgdown: do not edit by hand -->\n"
        ));
        assert!(!g(
            "a.html",
            "x\ny\n<!-- Generated by pkgdown: do not edit by hand -->\n"
        ));
        assert!(g(
            "a.htm",
            "<html>\n<body>\n<!-- This is an automatically generated file.\n"
        ));
        assert!(g("a.xhtml", "<!-- Generated by Doxygen 1.8.17 -->\nx\n"));
        assert!(g("a.HTML", "<!-- generated by doxygen 1.8 -->\nx\n"));
        assert!(!g("a.html", "<!-- Generated by Doxygen -->\nx\n"));
        assert!(!g(
            "a.html",
            "<!-- Generated by pkgdown: do not edit by hand -->"
        ));
        for gen_ in [
            "org mode",
            "Org  Mode 9.1",
            "latex2html",
            "jlatex2html",
            "groff",
            "makeinfo 6.5",
            "texi2html 1.82",
            "ronn-0.7.3",
        ] {
            let p = html(&format!(r#"<meta name="generator" content="{gen_}" />"#));
            assert!(g("a.html", &p), "{gen_}");
        }
        assert!(g(
            "a.html",
            &html("<meta content='groff' name='generator'>")
        ));
        assert!(g("a.html", &html("<meta name=generator content=groff>")));
        // The `/` of `/>` directly after an unquoted value is dropped.
        assert!(g("a.html", &html("<meta name=generator content=groff/>")));
        assert!(g(
            "a.html",
            &html("<META NAME=\"GENERATOR\" CONTENT=\"Groff\">")
        ));
        assert!(g(
            "a.html",
            &html(r#"<meta  name="generator"   content="groff"  />"#)
        ));
        assert!(g(
            "a.html",
            &html(r#"<meta name="generator" value="groff">"#)
        ));
        assert!(g(
            "a.html",
            &html("<meta charset=utf8><meta name=\"generator\" content=\"groff\">")
        ));
        assert!(!g(
            "a.html",
            &html(r#"<meta name="generator" content="Hand">"#)
        ));
        assert!(!g("a.html", &html(r#"<meta name="generator">"#)));
        assert!(!g(
            "a.html",
            &html(r#"<meta name="author" content="groff">"#)
        ));
        assert!(!g(
            "a.html",
            &html(r#"<meta name="generator" content="not groff">"#)
        ));
        assert!(!g(
            "a.html",
            &html(r#"<meta name="generator" content="groffer">"#)
        ));
        assert!(!g("a.html", &html("")));
        assert!(!g(
            "a.txt",
            &html(r#"<meta name="generator" content="groff">"#)
        ));
        // The last duplicate attribute wins (`to_h`).
        assert!(!g(
            "a.html",
            &html(r#"<meta name="generator" content="groff" content="x">"#)
        ));
        // Only the first 31 lines are searched.
        let late = format!(
            "{}<meta name=\"generator\" content=\"groff\">\n",
            "<p>\n".repeat(31)
        );
        assert!(!g("a.html", &late));
        let ok = format!(
            "{}<meta name=\"generator\" content=\"groff\">\n",
            "<p>\n".repeat(30)
        );
        assert!(g("a.html", &ok));
    }

    #[test]
    fn sorbet_rbi() {
        let rbi = "# typed: true\n\n# DO NOT EDIT MANUALLY\n# This is an autogenerated file.\n# Please run `bin/tapioca gem x` to regenerate.\n";
        assert!(g("a.rbi", rbi));
        assert!(g("a.RBI", rbi));
        assert!(g(
            "a.rbi",
            &rbi.replace("Please run", "Please instead update this file by running")
        ));
        assert!(!g("a.rbi", &rbi.replace("# typed:", "# type:")));
        assert!(!g(
            "a.rbi",
            &rbi.replace("DO NOT EDIT MANUALLY", "edit freely")
        ));
        assert!(!g("a.rbi", &rbi.replace("bin/tapioca", "bin/foo")));
        // `lines.count >= 5`, so the last line may be the text after the final newline.
        assert!(!g("a.rbi", "# typed: true\n\n# DO NOT EDIT MANUALLY\n#\n"));
        assert!(!g("a.rb", rbi));
    }

    #[test]
    fn invalid_utf8_does_not_break_rules() {
        let mut data = b"\xff\xfe junk\n".to_vec();
        data.extend_from_slice(b"// Generated by Haxe\n");
        assert!(is_generated_content("a.js", Some(&data)));
        let mut meta = b"\x80\n<meta name=\"generator\" content=\"groff\">\n".to_vec();
        meta.extend_from_slice(b"\xc3\n");
        assert!(is_generated_content("a.html", Some(&meta)));
        assert!(!is_generated_content("a.html", Some(b"\xff\xfe\n\xff\n")));
        // A multi-byte character cut by the size limit is harmless.
        let mut cut = Vec::new();
        while cut.len() < MAX_SIZE - 1 {
            cut.extend_from_slice(&[b'a'; 49]);
            cut.push(b'\n');
        }
        cut.truncate(MAX_SIZE - 1);
        cut.extend_from_slice("é".as_bytes());
        assert!(!is_generated_content("a.js", Some(&cut)));
    }

    #[test]
    fn content_rules_follow_may_be_generated_by_content() {
        // A blob that carries every header at once.
        let everything = [
            "// Code generated by x\n",
            "// Generated by Haxe\n",
            "/* Generated by PEG.js */\n",
            "TYPE=VIEW\n",
            "fileFormatVersion: 2\n",
            "%%Creator: Inkscape 1.0\n",
            "# Microsoft Developer Studio Generated Build File\n",
            "<meta name=\"generator\" content=\"groff\">\n",
            "# typed: true\n",
        ]
        .concat()
        .repeat(8);
        for path in [
            "a.go",
            "a.js",
            "a.css",
            "a.map",
            "a.xml",
            "a.ps",
            "a.proto",
            "a.py",
            "a.ts",
            "a.rb",
            "a.h",
            "a.c",
            "a.cc",
            "a.yml",
            "a.g",
            "a.mod",
            "a.meta",
            "a.java",
            "a.Rd",
            "a.hpp",
            "a.dart",
            "ppport.h",
            "a.yy",
            "a.dsp",
            "a.cs",
            "a.html",
            "a.rbi",
            "a.frm",
            "a.lua",
            "a.php",
            "a.m",
            "a.rs",
            "a.md",
            "a.txt",
            "Makefile",
            ".babelrc",
            "a.rd",
            "a.jsx",
            "a.GO",
            "dir.js/file",
            "a.png",
            "",
        ] {
            let by_path = is_generated_path(path);
            let may = may_be_generated_by_content(path);
            let all = is_generated_content(path, Some(everything.as_bytes()));
            if !may {
                assert_eq!(
                    all, by_path,
                    "{path} is not about content but its content mattered"
                );
                assert!(
                    content_rule(path, everything.as_bytes()).is_none(),
                    "{path}"
                );
            } else {
                assert_eq!(
                    all,
                    by_path || content_rule(path, everything.as_bytes()).is_some(),
                    "{path}"
                );
            }
        }
        // Every content rule is reachable from may_be_generated_by_content
        // through a file it is about.
        let examples: &[(&str, &str)] = &[
            ("minified_files?", "a.js"),
            ("has_source_map?", "a.css"),
            ("source_map?", "a.map"),
            ("compiled_coffeescript?", "a.js"),
            ("generated_parser?", "a.js"),
            ("generated_net_docfile?", "a.xml"),
            ("generated_postscript?", "a.eps"),
            ("generated_go?", "a.go"),
            ("generated_protocol_buffer_from_go?", "a.proto"),
            ("generated_protocol_buffer?", "a.php"),
            ("generated_javascript_protocol_buffer?", "a.js"),
            ("generated_typescript_protocol_buffer?", "a.ts"),
            ("generated_twirp_ruby?", "a.rb"),
            ("generated_apache_thrift?", "a.m"),
            ("generated_jni_header?", "a.h"),
            ("vcr_cassette?", "a.yml"),
            ("generated_antlr?", "a.g"),
            ("compiled_cython_file?", "a.c"),
            ("generated_module?", "a.mod"),
            ("generated_unity3d_meta?", "a.meta"),
            ("generated_racc?", "a.rb"),
            ("generated_jflex?", "a.java"),
            ("generated_grammarkit?", "a.java"),
            ("generated_roxygen2?", "a.Rd"),
            ("generated_jison?", "a.js"),
            ("generated_grpc_cpp?", "a.hpp"),
            ("generated_dart?", "a.dart"),
            ("generated_perl_ppport_header?", "ppport.h"),
            ("generated_gamemakerstudio?", "a.yyp"),
            ("generated_gimp?", "a.c"),
            ("generated_visualstudio6?", "a.dsp"),
            ("generated_haxe?", "a.lua"),
            ("generated_html?", "a.xhtml"),
            ("generated_jooq?", "a.java"),
            ("generated_sorbet_rbi?", "a.rbi"),
            ("generated_mysql_view_definition_format?", "a.frm"),
        ];
        assert_eq!(examples.len(), CONTENT_RULES.len());
        for r in CONTENT_RULES {
            let (_, path) = examples
                .iter()
                .find(|(name, _)| *name == r.name)
                .unwrap_or_else(|| panic!("no example for {}", r.name));
            assert!((r.applies)(&Name::new(path)), "{}", r.name);
            assert!(may_be_generated_by_content(path), "{}", r.name);
        }
        for path in ["a.go", "a.js", "a.lua", "a.cs", "a.php"] {
            assert!(
                content_rule(path, everything.as_bytes()).is_some(),
                "{path}"
            );
        }
        assert!(may_be_generated_by_content("a.go"));
        assert!(!may_be_generated_by_content("a.rs"));
        assert!(!may_be_generated_by_content("a.go.txt"));
        assert!(!may_be_generated_by_content("go"));
    }

    #[test]
    fn decide_without_content_follows_the_order() {
        use Decision::*;
        assert_eq!(decide_without_content("a.rs", Some(true)), Decided(true));
        assert_eq!(
            decide_without_content("go.sum", Some(false)),
            Decided(false)
        );
        assert_eq!(decide_without_content("go.sum", None), Decided(true));
        assert_eq!(decide_without_content("a.js", None), NeedsContent);
        assert_eq!(decide_without_content("a.rs", None), Decided(false));
    }

    #[test]
    fn linguist_rules_yield_to_the_attribute() {
        assert!(!is_generated("package-lock.json", None, Some(false)));
        assert!(is_generated("a.js", Some("x".repeat(200).as_bytes()), None));
        assert!(!is_generated(
            "a.js",
            Some("x".repeat(200).as_bytes()),
            Some(false)
        ));
    }
}
