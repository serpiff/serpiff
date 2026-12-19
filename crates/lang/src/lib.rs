//! Per-declaration outline extraction for source files.
//!
//! For a supported language, [`outline`] splits a file into an ordered,
//! gap-free partition of the file's lines: a `header` unit (package clause,
//! imports, file-level comments) followed by one unit per top-level
//! declaration. Every line of the file belongs to exactly one unit. This is
//! the foundation for per-declaration Viewed tracking and push-following
//! (see docs/design.md §4): a declaration's [`Decl::hash`] changes exactly
//! when its lines change, so a reviewer's Viewed state can survive an
//! unrelated edit elsewhere in the file and be dropped precisely for the
//! declarations that changed.
//!
//! Twelve languages are supported: Go ([`go::GoLanguage`], a case-sensitive
//! `.go` extension), Markdown ([`markdown::MarkdownLanguage`], `.md`/
//! `.markdown`), TypeScript/TSX ([`typescript::TypeScriptLanguage`] for
//! `.ts`/`.mts`/`.cts` including `.d.ts`, [`typescript::TsxLanguage`] for
//! `.tsx`), JavaScript ([`typescript::JavaScriptLanguage`] for
//! `.js`/`.jsx`/`.mjs`/`.cjs`, sharing TypeScript's rules), Rust
//! ([`rust::RustLanguage`], a case-sensitive `.rs` extension),
//! Kotlin ([`kotlin::KotlinLanguage`] for a case-sensitive `.kt`,
//! [`kotlin::KotlinScriptLanguage`] for `.kts` — see [`kotlin`]'s module
//! doc for the one rule that differs between them), and Swift
//! ([`swift::SwiftLanguage`], a case-sensitive `.swift` extension), Java
//! ([`java::JavaLanguage`], a case-sensitive `.java` extension), C#
//! ([`csharp::CSharpLanguage`], a case-sensitive `.cs` extension), Python
//! ([`python::PythonLanguage`], case-sensitive `.py` / `.pyi`), C++
//! ([`cpp::CppLanguage`], see [`is_cpp_path`] for the extension list; `.h` is
//! [`cpp::CHeaderLanguage`]), C ([`cpp::CLanguage`], a case-sensitive `.c`,
//! sharing the C++ rules — see [`is_c_path`]), and Perl
//! ([`perl::PerlLanguage`], see [`is_perl_path`] for the extension list);
//! anything else
//! yields [`Outline::Unsupported`]. Adding a language means adding a grammar crate
//! (or, for Markdown, reusing `comrak`, already a `serpiff-core`
//! dependency) and a [`Language`] impl — [`language_for`]'s match is the
//! only other place that needs to change. [`is_typescript_path`]/
//! [`is_javascript_path`]/[`is_rust_path`]/[`is_kotlin_path`]/[`is_swift_path`]/[`is_java_path`]/[`is_csharp_path`]/[`is_python_path`]/[`is_cpp_path`]/[`is_c_path`]/[`is_perl_path`] each expose one language's own
//! extension rule on its own, for a caller outside this crate
//! (`serpiff-core`'s LSP language table, docs/design.md §8) that needs to
//! match it without duplicating the extension list.
//!
//! Markdown's declaration unit is the heading *section* (docs/design.md
//! §4/§19): see [`markdown`]'s own module doc for the exact rule (every
//! heading is its own section, the no-heading fallback, key/slug shape).
//! Unlike Go, Markdown's
//! [`Language::decls`] never returns [`ParseError`] — a Markdown file
//! always parses, by construction of the format itself; only invalid UTF-8
//! or a NUL byte does (same as Go).
//!
//! A grouped declaration's key is the *first* spec's name, a deliberate
//! trade-off documented in docs/design.md §4: it keeps the key stable
//! across edits to the other specs, at the cost of being unstable when
//! the first spec itself is added, removed, or renamed. This shows up
//! for repeated single-blank-name idioms such as Go's interface
//! assertion pattern (`var _ I = (*T)(nil)`): several such `var`
//! declarations all key as `var:_`, `var:_#2`, `var:_#3`, ... in source
//! order, and inserting a new one earlier in the file renumbers every
//! later one — each is treated as a different declaration across that
//! edit rather than the same one moving.

mod call_sites;
mod cpp;
mod csharp;
mod go;
mod java;
mod kotlin;
mod markdown;
mod member;
pub mod partition;
mod perl;
mod python;
mod rust;
mod swift;
mod token_kind;
mod type_decl;
mod typescript;

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

pub use call_sites::CallSite;
pub use cpp::{CHeaderLanguage, CLanguage, CppLanguage};
pub use csharp::CSharpLanguage;
pub use go::GoLanguage;
pub use java::JavaLanguage;
pub use kotlin::{KotlinLanguage, KotlinScriptLanguage};
pub use markdown::{MarkdownLanguage, front_matter_len};
pub use perl::PerlLanguage;
pub use python::PythonLanguage;
pub use rust::RustLanguage;
pub use swift::SwiftLanguage;
pub use token_kind::{TokenKind, token_kind};
pub use typescript::{JavaScriptLanguage, TsxLanguage, TypeScriptLanguage};

/// What kind of unit a [`Decl`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclKind {
    /// The file's leading unit: package clause, imports, and any
    /// file-level comments/build tags before the first declaration.
    /// Present for an empty file, and always present for Go; a language
    /// with no requirement that content precede its first declaration
    /// (e.g. Markdown, when the very first line is already a heading) can
    /// omit it entirely instead of emitting a genuinely empty one — see
    /// [`markdown`]'s module doc for why.
    Header,
    /// A top-level function declaration.
    Func,
    /// A top-level method declaration (a function with a receiver).
    Method,
    /// A top-level type declaration, single or grouped (`type ( ... )`).
    Type,
    /// A top-level const declaration, single or grouped (`const ( ... )`).
    Const,
    /// A top-level var declaration, single or grouped (`var ( ... )`).
    Var,
    /// (Markdown) A heading section: a heading line plus everything up to
    /// (but not including) the *next* heading, whatever its level — every
    /// heading is its own `Section`, no absorption by level (see
    /// [`markdown`]'s module doc).
    Section,
    /// (TypeScript) A `class`/`abstract class` declaration's own head: the
    /// class node through the last non-method member before its first
    /// method (or the class body's opening `{` if there is none) — see
    /// [`typescript`]'s module doc for the full split. Also (Kotlin) a
    /// top-level `class`'s own head, split the same way, and a top-level
    /// `object`'s own head (key `object:O` rather than `class:C` — see
    /// [`kotlin`]'s module doc); a `class`/`object`/`companion object`
    /// nested one level inside either is this kind too, but as a single
    /// opaque unit rather than a head.
    Class,
    /// (TypeScript) An `interface` declaration. Also (Kotlin) an
    /// `interface`/`fun interface`, top-level or nested one level — unlike
    /// a TypeScript/Kotlin class, always kept whole, its methods never
    /// split into their own units, same as a Rust trait — see [`kotlin`]'s
    /// module doc.
    Interface,
    /// (TypeScript) An `enum` declaration.
    Enum,
    /// (TypeScript) A `namespace`/ambient `module`/`declare global` block.
    Namespace,
    /// (TypeScript) A top-level expression statement whose expression is a
    /// call (e.g. a test-framework `describe(...)` block or a bare
    /// `createRoot(...).render(...)` at module scope), or a member
    /// assignment (CommonJS `exports.f = ...`, `module.exports = ...`,
    /// `Foo.prototype.m = ...`; key `assign:exports.f`), or (Rust) a
    /// top-level macro-invocation item (`thread_local! { ... }`,
    /// `include!("x");`) — see [`typescript`]'s and [`rust`]'s module docs.
    Stmt,
    /// (Rust) A `struct`/`union` declaration.
    Struct,
    /// (Rust) A `trait` declaration, kept whole — unlike a TypeScript
    /// class, its methods are never split into their own units, see
    /// [`rust`]'s module doc.
    Trait,
    /// (Rust) An `impl` block's own head: the impl node through the last
    /// associated const/type member before its first method (or the
    /// body's opening `{` if there is none) — see [`rust`]'s module doc
    /// for the full split.
    Impl,
    /// (Rust) A `macro_rules!` definition.
    Macro,
    /// (Rust) A `mod` block: a bodyless `mod foo;`, an inline `mod foo {
    /// ... }`'s own head, or a whole `extern "C" { ... }` — see [`rust`]'s
    /// module doc.
    Mod,
    /// (Rust) A `use` declaration that appears after a scope's first real
    /// unit (a leading one folds into the header/head instead) — see
    /// [`rust`]'s module doc.
    Use,
    /// (Swift) A `protocol` declaration, kept whole like a Rust trait — see
    /// [`swift`]'s module doc.
    Protocol,
    /// (Swift) An `extension`'s own head (split like a class into head plus
    /// members) — see [`swift`]'s module doc.
    Extension,
    /// (Swift) An `actor`'s own head (split like a class into head plus
    /// members) — see [`swift`]'s module doc.
    Actor,
    /// (Java) A `module` declaration in `module-info.java`, one unit — see
    /// [`java`]'s module doc.
    Module,
    /// (C#) A `delegate` declaration, one unit — see [`csharp`]'s module doc.
    Delegate,
    /// (C#) A property with an accessor or expression body, or an `event`
    /// with `add` / `remove` — see [`csharp`]'s module doc.
    Property,
    /// (Python) A top-level assignment whose left side is an attribute or a
    /// subscript (`Foo.bar = …`) — see [`python`]'s module doc.
    Assign,
    /// (C++) A `union` head, split like a class — see [`cpp`]'s module doc.
    Union,
    /// (C++) A `#define` that comes after the scope's first unit (earlier
    /// ones are part of the header) — see [`cpp`]'s module doc.
    Define,
}

/// One unit of a file's outline: a contiguous, inclusive range of 1-based
/// line numbers, plus a stable [`key`](Decl::key) and a content [`hash`](Decl::hash).
///
/// A file's declarations partition it with no gaps: for consecutive
/// `Decl`s in the order [`Language::decls`] returns, `b.start_line ==
/// a.end_line + 1`. A unit ends at the last line of the run of blank
/// lines that immediately follows its syntactic end, so blank lines
/// immediately *after* a declaration belong to that declaration, while a
/// leading comment (never blank) still belongs to the declaration that
/// follows it; the last declaration's unit is additionally extended to
/// the file's last line, so trailing comments *and* blank lines after it
/// belong to it too.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decl {
    /// What kind of unit this is.
    pub kind: DeclKind,
    /// A human-readable name: `package foo` for the header, `Foo` for a
    /// function/type/const/var, `T.Foo` for a method (receiver type with
    /// any `*` stripped, dot, method name) — see [`typescript`]'s and
    /// [`rust`]'s module docs for their own per-kind name shapes (`C.get
    /// x`, `default`, `iife`, `describe 'a thing'` for TypeScript;
    /// `Type::method`, `<Type as Trait>::method`, `!Trait for Type`,
    /// `outer::inner::name` for Rust; `Box.init`, `Point: Equatable`,
    /// `print "x"`, `#Preview "Dark"` for Swift — see [`swift`]'s).
    pub name: String,
    /// A stable identifier for this unit within the file, used to track
    /// Viewed state across pushes: `header`, `func:Foo`, `method:T.Foo`,
    /// `type:Foo`, `const:Foo`, `var:Foo` (Go), or `h2:design-notes` (a
    /// Markdown `Section` — `h<level>:<slug>`, see [`markdown`]'s module
    /// doc for how the slug is built); `class:Foo`, `interface:Foo`,
    /// `enum:Foo`, `namespace:Foo`, `method:C.get x`, bare `default`, or
    /// `stmt:describe:a-thing`, or `assign:exports.f` (a top-level member
    /// assignment, CommonJS) (TypeScript/JavaScript — see [`typescript`]'s module
    /// doc for the full table); `struct:Foo`, `trait:Foo`, `impl:Foo`,
    /// `impl:Trait for Foo`, `method:Foo::new`, `method:<Foo as
    /// Trait>::m`, `macro:foo`, `mod:foo`, `use:std::fmt`, or a
    /// `outer::`-prefixed version of any of these for content nested
    /// inside a `mod` (Rust — see [`rust`]'s module doc for the full
    /// table); `func:String.f` (extension function), `class:C.Inner`/
    /// `object:C.Companion`/`interface:C.I` (a class/object/interface/
    /// companion object nested one level inside a top-level class/object),
    /// or `stmt:tasks.register:x` (a `.kts` top-level call) (Kotlin — see
    /// [`kotlin`]'s module doc for the full table); `struct:Point`,
    /// `extension:Point: Equatable`, `protocol:P`, `actor:A`,
    /// `method:Point.init(x:)` (argument labels only on an overload),
    /// `var:View.body`, `const:x`, `stmt:#Preview:Dark`, or
    /// `method:Outer.Inner.f` for a nested type's members (Swift — see
    /// [`swift`]'s module doc). For a grouped declaration (`type ( ... )`
    /// etc.) the name is the first spec's name. If two units would
    /// otherwise have the same key, the second occurrence in source order
    /// gets `#2` appended, the third `#3`, and so on; the first occurrence
    /// keeps the bare key.
    pub key: String,
    /// First line of the unit, 1-based, inclusive.
    pub start_line: u32,
    /// Last line of the unit, 1-based, inclusive.
    pub end_line: u32,
    /// `blake3` hex digest of the exact bytes spanning
    /// `start_line..=end_line` (including each line's trailing `\n` where
    /// present). Whitespace and comments are not normalized, so a
    /// comment-only edit inside the unit changes the hash.
    pub hash: String,
    /// The exact span of this declaration's own *name* — the identifier a
    /// reader would point at to say "this, not its body" — used by
    /// `serpiff-core` to tell a hover on a declaration's own name (which
    /// shows nothing new: the signature is already right there) apart from
    /// a hover on, say, a recursive call to that same name inside the
    /// declaration's body (which should still hover normally). `None` for
    /// [`DeclKind::Header`] (no single name to point at); for an empty
    /// grouped `type ()`/`const ()`/`var ()` (no spec at all, hence no name
    /// node either); and, for TypeScript, whenever the name node's own
    /// span isn't single-line (see [`typescript`]'s `maybe_span`) — nothing
    /// in that grammar guarantees every name-shaped node is single-line
    /// the way Go's grammar does.
    pub name_span: Option<NameSpan>,
    /// The receiver's type exactly as written, for a Go
    /// [`DeclKind::Method`] only: `*Server`, `Server`, `*Stack[T]`,
    /// `Map[K, V]` (type-argument separators normalised to `, `; a
    /// parenthesised `(*T)` loses its parentheses). [`Decl::name`] and
    /// [`Decl::key`] still carry the stripped `T.Foo` form, so changing a
    /// receiver between value and pointer keeps the unit's identity.
    /// `None` for every other kind and every other language, and left out
    /// of the JSON then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receiver: Option<String>,
}

/// The location of a [`Decl`]'s own name: one line, a half-open range of
/// **char** indices within it (never bytes — see `serpiff_lsp`'s doc
/// comment on why this codebase counts in `char`s everywhere outside that
/// crate's own UTF-16 boundary; tree-sitter's node positions are byte
/// columns, so [`go::GoLanguage`] converts before storing this).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NameSpan {
    /// 1-based, matching [`Decl::start_line`]/[`Decl::end_line`].
    pub line: u32,
    /// 0-based, inclusive.
    pub start_char: usize,
    /// 0-based, exclusive.
    pub end_char: usize,
}

/// The result of extracting a file's declaration outline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outline {
    /// The file's declarations, in source order, covering the whole file.
    Decls(Vec<Decl>),
    /// The file's extension is not a supported language.
    Unsupported,
    /// The file could not be parsed cleanly (the syntax tree contains an
    /// error), or the source is not valid UTF-8 text. For Swift and C#, an
    /// error confined to a function/closure/call body is tolerated rather
    /// than degrading the whole file (see [`swift`]'s and [`csharp`]'s module
    /// docs); C++ also tolerates short errors outside a body (see [`cpp`]'s).
    ParseError,
}

/// Whether `path`'s extension is one [`outline`] can actually parse
/// (currently a case-sensitive `.go`, `.md`, `.markdown`, `.ts`, `.mts`,
/// `.cts` — `.d.ts` included, since it just ends in `.ts` — `.tsx`, `.rs`,
/// `.swift`, `.java`, `.cs`, `.py`, `.pyi`, a C++ extension
/// ([`is_cpp_path`]), `.c`, or a Perl extension ([`is_perl_path`]); notably not `.js`/`.jsx`).
///
/// Exposed so a caller can decide whether a file is worth reading/batching
/// for declaration parsing at all, without invoking the parser (or even a
/// `git` blob read) for every other file — e.g. `serpiff-core`'s
/// `SessionService` filters a session's changed files down to supported
/// ones *before* batching the blob reads for its push-follow declaration
/// reconciliation. This is the single place that rule lives; [`outline`]
/// itself is defined in terms of it.
pub fn is_supported(path: &str) -> bool {
    language_for(path).is_some()
}

/// Extracts the declaration outline of `path` with contents `src`.
///
/// The language is chosen from `path`'s extension (see [`is_supported`]);
/// anything else returns [`Outline::Unsupported`] without looking at
/// `src`.
pub fn outline(path: &str, src: &[u8]) -> Outline {
    match language_for(path) {
        None => Outline::Unsupported,
        Some(lang) => match lang.decls(src) {
            Ok(decls) => Outline::Decls(decls),
            Err(ParseError) => Outline::ParseError,
        },
    }
}

/// The 1-based, inclusive line range of the member declaration (a struct
/// field, a method, an enum constant, a nested type, ...) whose name sits at
/// `line` (1-based) / `character` (0-based, counted in Unicode scalar values
/// — not UTF-16 units, not bytes) of `src`; `None` if `path`'s language has
/// no member table (only Go, Java, C#, Kotlin and Swift do), `src` has a syntax
/// error (Swift, Go and C# tolerate errors confined to bodies) or is
/// not valid UTF-8 / contains NUL, the position is outside
/// `src`, or the name is not inside a listed member declaration (e.g. a Go
/// `x := 1` in a function body). The walk up from the name also gives up
/// (`None`) on reaching a parameter list, a function body, a lambda, a
/// type-parameter list or (C#) an initializer before any member declaration, so a parameter, a Java
/// local or a type parameter never resolves to the wider enclosing method or
/// type. Go, Swift and C# tolerate syntax errors confined to
/// bodies (as their outlines do); then `None` is returned only if the
/// declaration found itself contains an error.
///
/// The range starts at the first line of the comment run directly above the
/// declaration (no blank line between), if any. Language servers that answer
/// `definition` with a bare name use this to narrow a peek from the enclosing
/// declaration unit down to the member itself (docs/design.md §12,
/// "言語サーバーが全体範囲を返さないときの補い").
pub fn member_span(path: &str, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
    language_for(path)?.member_span(src, line, character)
}

/// The 1-based inclusive line range of the whole type declaration (head,
/// fields and methods, up to the end of the declaration: its closing `}`,
/// or the end of a Python class body) whose **name** is at
/// (`line`, `character`) in `src`, for the language `path`'s extension
/// names. `line` is 1-based, `character` a 0-based count of Unicode scalar
/// values within that line.
///
/// `None` if the language has no type table (Go, Rust, Markdown, Perl: their
/// type is already one whole unit), `src` has a syntax error (Swift and C#
/// tolerate errors confined to bodies, as their outlines do), the position is
/// out of range, or it is not on the name of a type declaration: a method
/// name or anything inside a body yields `None`, and a nested type's name
/// gives the nested type's range only. The server uses this to extend a
/// peek that resolved onto a type's name from the head unit to the whole
/// declaration (docs/design.md §10, "型の宣言へのピーク").
pub fn type_span(path: &str, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
    language_for(path)?.type_span(src, line, character)
}

/// The names of the function calls on the lines `lines` (1-based) of `src`,
/// for the language `path`'s extension names (docs/design.md §72): the
/// identifier of `f()`, the `b` of `a.b()`, the `Foo` of `new Foo()`, each as
/// a [`CallSite`] (`start` / `end` count Unicode scalar values within the
/// line). A call counts by the line its identifier is on, not the line the
/// whole expression starts on. Ordered by line then column, without
/// duplicates.
///
/// Empty for an extension whose language reads no calls (Markdown included),
/// an empty `lines`, or `src` that is not clean UTF-8 text. A syntax error
/// does not hide the calls outside it; the inside of an error node is not
/// read.
pub fn call_sites(path: &str, src: &[u8], lines: &BTreeSet<u32>) -> Vec<CallSite> {
    match language_for(path) {
        Some(language) => language.call_sites(src, lines),
        None => Vec::new(),
    }
}

/// Whether the language of `path` has a call-site reader ([`call_sites`];
/// docs/design.md §72).
pub fn reads_calls(path: &str) -> bool {
    language_for(path).is_some_and(|language| language.reads_calls())
}

/// The [`Language`] impl for `path`'s extension, or `None` if it isn't one
/// [`outline`]/[`is_supported`] recognize. The single dispatch point both
/// are defined in terms of, so the two can never disagree with each other.
fn language_for(path: &str) -> Option<&'static dyn Language> {
    if path.ends_with(".go") {
        Some(&GoLanguage)
    } else if path.ends_with(".md") || path.ends_with(".markdown") {
        Some(&MarkdownLanguage)
    } else if is_typescript_path(path) {
        if path.ends_with(".tsx") {
            Some(&TsxLanguage)
        } else {
            Some(&TypeScriptLanguage)
        }
    } else if is_javascript_path(path) {
        Some(&JavaScriptLanguage)
    } else if is_rust_path(path) {
        Some(&RustLanguage)
    } else if is_kotlin_path(path) {
        if path.ends_with(".kts") {
            Some(&KotlinScriptLanguage)
        } else {
            Some(&KotlinLanguage)
        }
    } else if is_swift_path(path) {
        Some(&SwiftLanguage)
    } else if is_java_path(path) {
        Some(&JavaLanguage)
    } else if is_csharp_path(path) {
        Some(&CSharpLanguage)
    } else if is_python_path(path) {
        Some(&PythonLanguage)
    } else if is_c_path(path) {
        Some(&CLanguage)
    } else if is_c_header_path(path) {
        Some(&CHeaderLanguage)
    } else if is_cpp_path(path) {
        Some(&CppLanguage)
    } else if is_perl_path(path) {
        Some(&PerlLanguage)
    } else {
        None
    }
}

/// Whether `path`'s extension is one of the ones [`TypeScriptLanguage`]/
/// [`TsxLanguage`] together handle: `.ts`, `.mts`, `.cts` (`.d.ts`
/// included, since it just ends in `.ts`), or `.tsx` — case-sensitive, like
/// every extension check in this module. The single place that list of
/// extensions lives; [`language_for`] is defined in terms of it (rather
/// than duplicating the list), so the two can never disagree.
///
/// Public so a caller outside this crate that needs the same rule doesn't
/// have to duplicate the extension list either. `serpiff-core`'s LSP
/// language table (docs/design.md §8) is the motivating caller: it
/// dispatches `hover`/`definition`/`calls` requests to a TypeScript
/// language server for exactly the paths this function accepts, so the two
/// must never drift apart. Equivalent to `is_supported(path) &&
/// !path.ends_with(".go") && !(path.ends_with(".md") ||
/// path.ends_with(".markdown")) && !path.ends_with(".rs") &&
/// !path.ends_with(".swift")`, but stated
/// directly rather than by exclusion.
pub fn is_typescript_path(path: &str) -> bool {
    path.ends_with(".tsx")
        || path.ends_with(".ts")
        || path.ends_with(".mts")
        || path.ends_with(".cts")
}

/// Whether `path` is a JavaScript source file — a case-sensitive `.js`,
/// `.jsx`, `.mjs` or `.cjs` extension check, the single place that list
/// lives so [`language_for`] and (later) `serpiff-core`'s LSP language
/// table (docs/design.md §8) can never disagree about what counts as
/// JavaScript. Mirrors [`is_typescript_path`]; public for the same reason.
pub fn is_javascript_path(path: &str) -> bool {
    path.ends_with(".js")
        || path.ends_with(".jsx")
        || path.ends_with(".mjs")
        || path.ends_with(".cjs")
}

/// Whether `path` is a Rust source file — a case-sensitive `.rs` extension
/// check, the single place that rule lives so [`language_for`] and
/// `serpiff-core`'s LSP language table (docs/design.md §8, Issue #164)
/// can never disagree about what counts as Rust. Mirrors
/// [`is_typescript_path`]'s own role for TypeScript; public for the same
/// reason.
pub fn is_rust_path(path: &str) -> bool {
    path.ends_with(".rs")
}

/// Whether `path` is a Kotlin source file — a case-sensitive `.kt`/`.kts`
/// extension check, the single place that rule lives so [`language_for`]
/// and `serpiff-core`'s LSP language table (docs/design.md §8, Issue #245
/// stage 2) can never disagree about what counts as Kotlin. Mirrors
/// [`is_typescript_path`]/[`is_rust_path`]'s own role; public for the same
/// reason. Doesn't distinguish `.kt` from `.kts` — a caller that needs to
/// (to pick between [`KotlinLanguage`] and [`KotlinScriptLanguage`], or an
/// LSP language table with a single Kotlin entry that doesn't care) checks
/// `path.ends_with(".kts")` itself, same as [`language_for`] does.
pub fn is_kotlin_path(path: &str) -> bool {
    path.ends_with(".kt") || path.ends_with(".kts")
}

/// Whether `path` is a Swift source file — a case-sensitive `.swift`
/// extension check, the single place that rule lives so [`language_for`]
/// and `serpiff-core`'s LSP language table (docs/design.md §8, Issue
/// #246) can never disagree about what counts as Swift. Mirrors
/// [`is_rust_path`]/[`is_kotlin_path`].
pub fn is_swift_path(path: &str) -> bool {
    path.ends_with(".swift")
}

/// Whether `path` is a Java source file — a case-sensitive `.java`
/// extension check, the single place that rule lives so [`language_for`]
/// and (later) `serpiff-core`'s LSP language table (docs/design.md §8,
/// Issue #269) can never disagree about what counts as Java. Mirrors
/// [`is_swift_path`].
pub fn is_java_path(path: &str) -> bool {
    path.ends_with(".java")
}

/// Whether `path` is a C# source file — a case-sensitive `.cs` extension
/// check, the single place that rule lives (docs/design.md §4, "C#", Issue
/// #335; `serpiff-core`'s LSP language table will use it later, §8).
/// Mirrors [`is_java_path`].
pub fn is_csharp_path(path: &str) -> bool {
    path.ends_with(".cs")
}

/// Whether `path` is a Python source file — a case-sensitive `.py` / `.pyi`
/// extension check, the single place that rule lives (docs/design.md §4,
/// "Python", Issue #333; `serpiff-core`'s LSP language table will use it
/// later, §8). Mirrors [`is_csharp_path`].
pub fn is_python_path(path: &str) -> bool {
    path.ends_with(".py") || path.ends_with(".pyi")
}

/// Whether `path` is a C++ source file — a case-sensitive extension check
/// (`.cpp` / `.cc` / `.cxx` / `.c++` / `.hpp` / `.hh` / `.hxx` / `.h++` /
/// `.ipp` / `.inl` / `.tpp` / `.cppm`, and `.h`, which may really be C or
/// Objective-C but is read with the C++ grammar), the single place that
/// rule lives (docs/design.md §4, "C++", Issue #334). Mirrors
/// [`is_csharp_path`].
pub fn is_cpp_path(path: &str) -> bool {
    [
        ".cpp", ".cc", ".cxx", ".c++", ".hpp", ".hh", ".hxx", ".h++", ".ipp", ".inl", ".tpp",
        ".cppm",
    ]
    .iter()
    .any(|ext| path.ends_with(ext))
        || is_c_header_path(path)
}

/// Whether `path` is a `.h` file (case-sensitive): the one C++ extension that
/// [`language_for`] gives its own language ([`CHeaderLanguage`], C++ first and
/// then C). It is part of [`is_cpp_path`] (that function is the list of every
/// extension of the C++ family, `.h` included — they match through this
/// function, so the two cannot drift apart), and it is the single place the
/// `.h` extension is spelled. Private: callers outside the crate only need
/// [`is_cpp_path`].
fn is_c_header_path(path: &str) -> bool {
    path.ends_with(".h")
}

/// Whether `path` is a C source file — a case-sensitive `.c` extension check
/// (`.h` is C++'s, see [`is_cpp_path`]), the single place that rule lives
/// (docs/design.md §4, "C", Issue #336; `serpiff-core`'s LSP language table
/// will use it later, §8). Mirrors [`is_csharp_path`].
pub fn is_c_path(path: &str) -> bool {
    path.ends_with(".c")
}

/// Whether `path` is a C / C++ translation unit (not a header): a
/// case-sensitive `.c` / `.cc` / `.cpp` / `.cxx` / `.c++` / `.cppm` check, the
/// single place those spellings live for "is this a source" (docs/design.md
/// §72, "ヘッダーを指す答えの聞き直し", Issue #1302). Every one of them is also
/// [`is_cpp_path`] or [`is_c_path`] (a test keeps the lists from drifting);
/// the headers (`.h` / `.hpp` / `.hh` / `.hxx` / `.h++` / `.ipp` / `.inl` /
/// `.tpp`) are not.
pub fn is_c_or_cpp_source_path(path: &str) -> bool {
    C_OR_CPP_SOURCE_EXTENSIONS
        .iter()
        .any(|ext| path.ends_with(ext))
}

/// The extensions [`is_c_or_cpp_source_path`] accepts.
const C_OR_CPP_SOURCE_EXTENSIONS: [&str; 6] = [".c", ".cc", ".cpp", ".cxx", ".c++", ".cppm"];

/// Whether `path` is a Perl source file — a case-sensitive `.pl` / `.pm` /
/// `.t` / `.PL` / `.psgi` extension check, the single place that rule lives
/// (docs/design.md §4, "Perl", Issue #423; `serpiff-core`'s LSP language
/// table will use it later, §8). `.PL` is `Makefile.PL` / `Build.PL`.
/// Mirrors [`is_python_path`].
pub fn is_perl_path(path: &str) -> bool {
    [".pl", ".pm", ".t", ".PL", ".psgi"]
        .iter()
        .any(|ext| path.ends_with(ext))
}

/// A language-specific declaration extractor. Implemented per supported
/// language ([`GoLanguage`] for Go); [`outline`] dispatches to one of
/// these based on the file's extension.
pub trait Language {
    /// The tree-sitter grammar this language is read with, or `None` for a
    /// language that has none (Markdown). The one place the extension to
    /// grammar choice lives, so [`token_kind`] needs no table of its own.
    fn grammar(&self) -> Option<tree_sitter::Language> {
        None
    }

    /// Extracts the ordered, gap-free list of [`Decl`]s covering `src`.
    ///
    /// Every unit ends at the last line of the run of blank lines
    /// (`line.trim().is_empty()`) that immediately follows its syntactic
    /// end — a declaration node's last line, or, for the header, its own
    /// language-specific end (e.g. the last import or the package clause
    /// in Go) — so the next unit starts at the first following non-blank
    /// line and still owns its own leading comments; the last unit still
    /// extends to the file's last line. Implementors must follow this
    /// rule: it's what keeps an edit entirely inside one unit from
    /// changing a neighboring unit's [`Decl::hash`].
    ///
    /// Returns [`ParseError`] if `src` is not valid UTF-8, contains a NUL
    /// byte, or parses with a syntax error.
    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError>;

    /// The line range of the nested member declaration whose name is at
    /// (`line`, `character`), or `None` if this language has no member
    /// table (the default), the position is out of range, `src` is not
    /// clean text, or no ancestor of the name is a member declaration (or
    /// the walk up reaches a parameter list, a body, a lambda, a
    /// type-parameter list or, in C#, a field's or property's initializer
    /// first). Any syntax error yields `None`, except that Go, Swift and C#
    /// tolerate errors confined to bodies like their `decls` do, then yielding `None` only if the declaration found itself
    /// contains an error. See [`member_span`] (the free function), which
    /// dispatches here.
    fn member_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        let _ = (src, line, character);
        None
    }

    /// The line range of the whole type declaration whose name is at
    /// (`line`, `character`); `None` by default (no type table), and when
    /// the position is not on a type's own name, `src` is not clean text or
    /// has a syntax error the language does not tolerate. See [`type_span`]
    /// (the free function), which dispatches here.
    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        let _ = (src, line, character);
        None
    }

    /// Whether [`Language::call_sites`] has a rule for this language.
    fn reads_calls(&self) -> bool {
        false
    }

    /// The names of the function calls on the `lines` of `src`; empty by
    /// default (no rule for this language yet). See [`call_sites`] (the free
    /// function), which dispatches here.
    fn call_sites(&self, src: &[u8], lines: &BTreeSet<u32>) -> Vec<CallSite> {
        let _ = (src, lines);
        Vec::new()
    }
}

/// `src` could not be turned into a clean outline: it is not valid UTF-8,
/// contains a NUL byte, or its syntax tree contains an error node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("failed to parse source")]
pub struct ParseError;

/// Appends `#2`, `#3`, ... to the key of every [`Decl`] beyond the first
/// with a given key, in the order they appear in `decls`. The first
/// occurrence of a key is left unchanged.
///
/// This is shared across languages (not Go-specific): any language's
/// [`Language::decls`] impl can build unit keys and call this to resolve
/// collisions in source order.
pub(crate) fn dedupe_keys(decls: &mut [Decl]) {
    use std::collections::HashMap;

    let mut seen: HashMap<String, u32> = HashMap::new();
    for decl in decls.iter_mut() {
        let count = seen.entry(decl.key.clone()).or_insert(0);
        *count += 1;
        if *count > 1 {
            decl.key = format!("{}#{}", decl.key, *count);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupe_keys_leaves_first_occurrence_bare() {
        let mut decls = vec![
            Decl {
                kind: DeclKind::Var,
                name: "a".to_string(),
                key: "var:a".to_string(),
                start_line: 1,
                end_line: 1,
                hash: String::new(),
                name_span: None,
                receiver: None,
            },
            Decl {
                kind: DeclKind::Var,
                name: "a".to_string(),
                key: "var:a".to_string(),
                start_line: 2,
                end_line: 2,
                hash: String::new(),
                name_span: None,
                receiver: None,
            },
            Decl {
                kind: DeclKind::Var,
                name: "a".to_string(),
                key: "var:a".to_string(),
                start_line: 3,
                end_line: 3,
                hash: String::new(),
                name_span: None,
                receiver: None,
            },
        ];
        dedupe_keys(&mut decls);
        assert_eq!(decls[0].key, "var:a");
        assert_eq!(decls[1].key, "var:a#2");
        assert_eq!(decls[2].key, "var:a#3");
    }

    #[test]
    fn non_go_extension_is_unsupported() {
        assert_eq!(outline("notes.txt", b"hello"), Outline::Unsupported);
    }

    #[test]
    fn extension_match_is_case_sensitive() {
        // ".Go" is not ".go": must not be routed to the Go extractor.
        assert_eq!(outline("main.Go", b"package foo"), Outline::Unsupported);
    }

    #[test]
    fn is_supported_matches_outlines_own_dispatch() {
        assert!(is_supported("main.go"));
        assert!(!is_supported("notes.txt"));
        assert!(!is_supported("main.Go"));
    }

    #[test]
    fn rust_extension_is_supported_and_dispatches_to_rust() {
        assert!(is_supported("main.rs"));
        assert!(matches!(
            outline("main.rs", b"fn f() {}\n"),
            Outline::Decls(_)
        ));
        assert!(
            !is_supported("main.RS"),
            "extension match is case-sensitive"
        );
    }

    #[test]
    fn swift_extension_is_supported_and_dispatches_to_swift() {
        assert!(is_supported("Sources/App/main.swift"));
        assert!(is_swift_path("Sources/App/main.swift"));
        assert!(matches!(
            outline("main.swift", b"func f() {}\n"),
            Outline::Decls(_)
        ));
        assert!(
            !is_supported("main.SWIFT"),
            "extension match is case-sensitive"
        );
        assert!(!is_swift_path("main.SWIFT"));
        assert!(!is_swift_path("main.rs"));
        assert!(!is_rust_path("main.swift"));
    }

    #[test]
    fn java_extension_is_supported_and_dispatches_to_java() {
        assert!(is_supported("src/main/java/App.java"));
        assert!(is_java_path("src/main/java/App.java"));
        assert!(matches!(
            outline("App.java", b"class App {}\n"),
            Outline::Decls(_)
        ));
        assert!(
            !is_supported("App.JAVA"),
            "extension match is case-sensitive"
        );
        assert!(!is_java_path("App.JAVA"));
        assert!(!is_java_path("main.swift"));
        assert!(!is_swift_path("App.java"));
    }

    #[test]
    fn csharp_extension_is_supported_and_dispatches_to_csharp() {
        assert!(is_supported("src/App.cs"));
        assert!(is_csharp_path("src/App.cs"));
        assert!(matches!(
            outline("App.cs", b"class App {}\n"),
            Outline::Decls(_)
        ));
        assert!(!is_supported("App.CS"), "extension match is case-sensitive");
        assert!(!is_csharp_path("App.CS"));
        assert!(!is_csharp_path("App.csx"));
        assert!(!is_csharp_path("App.csproj"));
    }

    #[test]
    fn perl_extensions_are_supported_and_dispatch_to_perl() {
        for path in [
            "a.pl",
            "lib/Foo/Bar.pm",
            "t/basic.t",
            "Makefile.PL",
            "app.psgi",
        ] {
            assert!(is_supported(path), "{path}");
            assert!(is_perl_path(path), "{path}");
            assert!(
                matches!(outline(path, b"sub f { 1 }\n"), Outline::Decls(_)),
                "{path}"
            );
        }
        assert!(!is_supported("a.PM"), "extension match is case-sensitive");
        assert!(!is_perl_path("a.PM"));
        assert!(!is_perl_path("a.pL"));
        assert!(!is_perl_path("a.pod"));
        assert!(!is_perl_path("a.pls"));
        assert!(!is_perl_path("a.rt"));
        assert!(!is_perl_path("script/mojo"));
    }

    #[test]
    fn python_extensions_are_supported_and_dispatch_to_python() {
        assert!(is_supported("src/app.py"));
        assert!(is_supported("stubs/os.pyi"));
        assert!(is_python_path("src/app.py"));
        assert!(is_python_path("stubs/os.pyi"));
        assert!(matches!(outline("app.py", b"X = 1\n"), Outline::Decls(_)));
        assert!(!is_supported("app.PY"), "extension match is case-sensitive");
        assert!(!is_python_path("app.PY"));
        assert!(!is_python_path("app.pyc"));
        assert!(!is_python_path("app.pyw"));
        assert!(!is_python_path("app.pyx"));
    }

    #[test]
    fn cpp_extensions_are_supported_and_dispatch_to_cpp() {
        for path in [
            "a.cpp",
            "a.cc",
            "a.cxx",
            "a.c++",
            "a.hpp",
            "a.hh",
            "a.hxx",
            "a.h++",
            "a.ipp",
            "a.inl",
            "a.tpp",
            "a.cppm",
            "a.h",
            "src/dir/a.cc",
        ] {
            assert!(is_supported(path), "{path}");
            assert!(is_cpp_path(path), "{path}");
            assert!(
                matches!(outline(path, b"void f() {}\n"), Outline::Decls(_)),
                "{path}"
            );
        }
        // Case-sensitive like every other extension, and C stays out.
        for path in ["a.CPP", "a.H", "a.c", "a.cs", "a.cpp.txt", "Makefile"] {
            assert!(!is_cpp_path(path), "{path}");
        }
    }

    #[test]
    fn c_or_cpp_sources_are_told_from_headers() {
        for ext in C_OR_CPP_SOURCE_EXTENSIONS {
            let path = format!("src/a{ext}");
            assert!(is_c_or_cpp_source_path(&path), "{path}");
            assert!(is_cpp_path(&path) || is_c_path(&path), "{path}");
        }
        for path in [
            "a.h",
            "a.hpp",
            "a.hh",
            "a.hxx",
            "a.h++",
            "a.ipp",
            "a.inl",
            "a.tpp",
            "a.CPP",
            "a.C",
            "a.cs",
            "a.cpp.txt",
            "Makefile",
            "c",
        ] {
            assert!(!is_c_or_cpp_source_path(path), "{path}");
        }
    }

    #[test]
    fn c_extension_is_supported_and_dispatches_to_c() {
        for path in ["a.c", "src/dir/a.c"] {
            assert!(is_supported(path), "{path}");
            assert!(is_c_path(path), "{path}");
            assert!(
                matches!(outline(path, b"void f() {}\n"), Outline::Decls(_)),
                "{path}"
            );
        }
        // Case-sensitive; `.h` and the C++ extensions are not C's.
        for path in [
            "a.C", "a.h", "a.cc", "a.cpp", "a.c++", "a.cs", "a.c.txt", "c",
        ] {
            assert!(!is_c_path(path), "{path}");
        }
        assert!(!is_supported("a.C"));
        // The dispatch is by extension: a `.c` file gets the `.c` rules
        // (a prototype before the first definition is header), `.h` and
        // `.cpp` do not.
        let src = b"int f(int);\nint f(int x) { return x; }\n";
        let keys = |path: &str| match outline(path, src) {
            Outline::Decls(d) => d.into_iter().map(|d| d.key).collect::<Vec<_>>(),
            other => panic!("{path}: {other:?}"),
        };
        assert_eq!(keys("a.c"), ["header", "func:f"]);
        assert_eq!(keys("a.h"), ["func:f(int)", "func:f(int)#2"]);
    }

    #[test]
    fn markdown_extensions_are_supported_and_dispatch_to_markdown() {
        assert!(is_supported("README.md"));
        assert!(is_supported("docs/design.markdown"));
        assert!(!is_supported("README.MD"));
        assert!(matches!(
            outline("README.md", b"# Title\n"),
            Outline::Decls(_)
        ));
        assert!(matches!(
            outline("README.markdown", b"# Title\n"),
            Outline::Decls(_)
        ));
    }

    #[test]
    fn typescript_extensions_are_supported_and_dispatch_to_typescript() {
        for path in ["main.ts", "main.mts", "main.cts", "lib.d.ts"] {
            assert!(is_supported(path), "{path} should be supported");
            assert!(
                matches!(outline(path, b"function f() {}\n"), Outline::Decls(_)),
                "{path} should parse"
            );
        }
        assert!(
            !is_supported("main.TS"),
            "extension match is case-sensitive"
        );
    }

    #[test]
    fn javascript_extensions_are_supported_and_dispatch_to_javascript() {
        for path in ["main.js", "App.jsx", "main.mjs", "main.cjs"] {
            assert!(is_supported(path), "{path} should be supported");
            assert!(is_javascript_path(path), "{path} should be javascript");
            assert!(
                matches!(outline(path, b"function f() {}\n"), Outline::Decls(_)),
                "{path} should parse"
            );
        }
        for path in ["main.JS", "App.JSX", "main.MJS", "main.CJS"] {
            assert!(!is_supported(path), "{path}: case-sensitive");
            assert!(!is_javascript_path(path), "{path}: case-sensitive");
        }
    }

    #[test]
    fn tsx_extension_is_supported_and_dispatches_to_tsx() {
        assert!(is_supported("App.tsx"));
        assert!(matches!(
            outline("App.tsx", b"const el = <div>hi</div>;\n"),
            Outline::Decls(_)
        ));
        assert!(
            !is_supported("App.TSX"),
            "extension match is case-sensitive"
        );
    }

    #[test]
    fn kotlin_extensions_are_supported_and_dispatch_to_kotlin() {
        assert!(is_supported("Main.kt"));
        assert!(is_supported("build.gradle.kts"));
        assert!(matches!(
            outline("Main.kt", b"fun f() {}\n"),
            Outline::Decls(_)
        ));
        assert!(matches!(
            outline("build.gradle.kts", b"plugins {\n    id(\"x\")\n}\n"),
            Outline::Decls(_)
        ));
        assert!(
            !is_supported("Main.KT"),
            "extension match is case-sensitive"
        );
        assert!(
            !is_supported("Main.KTS"),
            "extension match is case-sensitive"
        );
    }

    #[test]
    fn is_kotlin_path_matches_both_kt_and_kts() {
        assert!(is_kotlin_path("Main.kt"));
        assert!(is_kotlin_path("build.gradle.kts"));
        assert!(!is_kotlin_path("Main.KT"), "case-sensitive");
        assert!(!is_kotlin_path("main.go"));
    }

    #[test]
    fn is_typescript_path_matches_every_typescript_and_tsx_extension() {
        for path in ["main.ts", "main.mts", "main.cts", "lib.d.ts", "App.tsx"] {
            assert!(is_typescript_path(path), "{path} should match");
        }
        assert!(!is_typescript_path("main.TS"), "case-sensitive");
        assert!(!is_typescript_path("main.go"));
        assert!(!is_typescript_path("main.js"), "plain JS is not TypeScript");
    }

    #[test]
    fn is_typescript_path_agrees_with_language_for_in_both_directions() {
        // n3 review fix: check agreement in BOTH directions, not just
        // "everything `is_typescript_path` accepts is supported" — every
        // one of `language_for`'s OTHER dispatch branches (go/markdown/
        // rust) must also be confirmed NOT TypeScript, and every
        // unsupported path must agree (`false`) on both sides too. Since
        // `language_for`'s match is exhaustive over exactly these cases,
        // this pins down full equivalence between `is_typescript_path` and
        // "`language_for` would return `TypeScriptLanguage`/`TsxLanguage`"
        // without needing to inspect the trait object's concrete type.

        // Forward: TypeScript/TSX paths.
        for path in ["main.ts", "main.mts", "main.cts", "lib.d.ts", "App.tsx"] {
            assert!(is_typescript_path(path), "{path} should be typescript");
            assert!(is_supported(path), "{path} should be supported");
        }

        // Reverse: every OTHER language `language_for` dispatches to.
        for path in [
            "main.go",
            "README.md",
            "docs/design.markdown",
            "main.rs",
            "Main.kt",
            "build.gradle.kts",
            "main.swift",
            "Main.java",
            "main.js",
            "App.jsx",
            "main.mjs",
            "main.cjs",
            "Program.cs",
            "app.py",
            "types.pyi",
            "main.cpp",
        ] {
            assert!(is_supported(path), "{path} should be supported");
            assert!(
                !is_typescript_path(path),
                "{path} is supported by a different language, not typescript"
            );
        }

        // Neither: unsupported by any language.
        for path in ["main.JS", "notes.txt"] {
            assert!(!is_supported(path), "{path} should be unsupported");
            assert!(!is_typescript_path(path), "{path} should not be typescript");
        }
    }

    #[test]
    fn rust_reads_calls_by_its_lowercase_extension_only() {
        assert!(reads_calls("a.rs"));
        assert!(!reads_calls("a.RS"));
    }
}
