//! C++ declaration extraction via `tree-sitter-cpp` (docs/design.md §4,
//! "C++", Issue #334).
//!
//! The extensions are case-sensitive (see [`crate::is_cpp_path`]); `.h` is
//! read as C++ too (and as C when the C++ grammar degrades the file). The
//! shape follows [`csharp`](crate::csharp): a `class` / `struct` / `union`
//! splits into a head unit plus one unit per member
//! *definition* ([`type_units`]), recursively for nested ones, with the outer
//! type's name prefixed to every name and key (`class:Outer::Inner`,
//! `method:Outer::Inner::f`). Namespaces and `extern "C" { … }` are
//! containers, never units and never part of a key. Nothing inside a function
//! body is ever looked at (local classes and lambdas are not units).
//!
//! ## Units
//!
//! - **Top level and namespace scope**: `function_definition` and a function
//!   `declaration` (a prototype is a unit too) become [`DeclKind::Func`]
//!   (`func:f`), or [`DeclKind::Method`] when the written name is qualified
//!   (`method:ns::Foo::bar`). A function-shaped macro with a body and no
//!   return type (`TEST(Suite, Name) { … }`) is a [`DeclKind::Macro`], and so
//!   is doctest's call statement plus the block that follows it
//!   (`TEST_CASE("x") { … }`, which the grammar reads as an
//!   `expression_statement` with a MISSING `;` and a top-level
//!   `compound_statement`). Also: `class` / `struct` / `union` heads,
//!   `enum`, `using X = …` / `typedef` / `concept` (`type`), variables
//!   (`var`), macro call statements and `static_assert` (`stmt`), and
//!   `#define`s that come after the scope's first unit (`define`).
//! - **Class members**: only member functions *with a body* are units
//!   (`method:Foo::bar`). Data members, declaration-only methods,
//!   `= default` / `= delete`, `using`, `friend` and nested forward
//!   declarations are head-ish: they extend the head while they precede the
//!   first member unit, otherwise they ride into the next member unit (the
//!   last one, if nothing follows). An access specifier (`public:`) is never a
//!   unit: before the first member unit it is part of the head, after it it
//!   rides into the next unit like a comment. Nested classes and enums are
//!   units (an anonymous nested enum / union is head-ish).
//! - **Header-ish** items: `#include`, `#pragma` and other directive calls,
//!   `using namespace` / using-declarations, namespace aliases, forward
//!   declarations (`class Foo;`, `template <class T> struct S;`, an opaque
//!   `enum E : int;`), C++20 module directives (`import x;`, recognized by
//!   their text because the grammar misreads them) and, before the first
//!   unit, `#define`s. The header runs to the last of them before the scope's
//!   first *breaker* (the first unit that is not a variable, type alias,
//!   `#define` or macro call statement); the simple units in between are
//!   absorbed into the header ([`ScopeState::finish`]). Later ones ride along
//!   into the next unit.
//! - **Namespaces and `extern "C" { … }`**: their children are classified as
//!   if they sat at the enclosing level. One that precedes every unit puts
//!   its opening line (up to `{`) into the header (and everything through the
//!   closing `}` when nothing inside is a unit); one after the first unit
//!   rides into the next unit. The closing `}` belongs to the last unit
//!   inside. `extern "C" void f();` (no braces) is the declaration itself.
//! - **Preprocessor**: a file-wide include guard (the first token is
//!   `#ifndef X`, followed by `#define X`, and the matching `#endif` is the
//!   last token) is unwrapped: `#ifndef` / `#define` belong to the header and
//!   the `#endif` line to the last unit. Any other `#if` / `#ifdef` /
//!   `#ifndef` chain is flattened exactly like C#'s: declarations inside are
//!   classified in place, `#if` rides into the next unit, `#elif` / `#else` /
//!   `#endif` attach to the last unit of the same branch.
//!
//! ## Keys
//!
//! Namespaces never reach a key (an `.cc` file is nearly all inside one).
//! An out-of-class definition keeps its written qualified name
//! (`void ns::Foo::bar()` is `method:ns::Foo::bar`) minus template arguments
//! (`Box<T>::get` is `method:Box::get`) — unless the arguments are not just
//! the template's own parameter names (an explicit or partial specialization
//! keeps them, see [`Cx::scope_text`]). Templates are transparent; explicit /
//! partial specializations keep their written arguments in the name
//! (`struct:hash<Foo>`, `func:max_of<int>`). **Overloads**: when two or more
//! function-like units in the *same scope* end up with the same key, each gets
//! its parameter types appended (`func:f(int,const std::string&)`, `()` with
//! none) plus a member function's `const` / `volatile` / `&` / `&&`
//! qualifiers (`method:Foo::get() const`); see [`apply_overload_types`].
//!
//! ## Syntax errors
//!
//! `tree-sitter-cpp` breaks on macros all over real C++ (74.7% of files in
//! the six sample repositories hit an `ERROR` when nothing is done about it),
//! so three measures combine (docs/design.md §4, "C++"):
//!
//! 1. [`preprocess`]: before parsing, a handful of macro shapes are
//!    overwritten with spaces of the same length (newlines kept), so every
//!    position, line number and byte offset stays valid and the unit hashes
//!    are still taken from the untouched source.
//! 2. [`errors_tolerated`]: an `ERROR` / `MISSING` inside a body is tolerated
//!    unless its text (after its first line) starts a declaration; one outside
//!    a body is tolerated when it spans at most [`MAX_OUTSIDE_ERROR_LINES`]
//!    lines and contains no declaration start, and then it is simply not a
//!    unit (it rides into the next one like a comment). Anything else is a
//!    [`ParseError`] (the file degrades to a single unit).
//! 3. [`reads_silently_wrong`]: some misreads leave no `ERROR` at all (a
//!    macro read as a type and a name swallows what follows into a
//!    "function body"); the shapes that cannot occur in real C++ are
//!    detected and also degrade the file.
//!
//! ## C (`.c`, `.h`; docs/design.md §4, "C", Issue #336)
//!
//! C shares everything above: `tree-sitter-cpp` descends from `tree-sitter-c`
//! and the node names are the same, so the rules are not duplicated. Only the
//! grammar and a few rules depend on the extension ([`decls_impl`]):
//!
//! - **Grammar**: `.c` ([`CLanguage`]) is read with `tree-sitter-c` and, when
//!   that degrades the file ([`ParseError`]), again with `tree-sitter-cpp`;
//!   `.h` ([`CHeaderLanguage`]) the other way round; the other C++ extensions
//!   ([`CppLanguage`]) with `tree-sitter-cpp` only. Which grammar read the
//!   file never changes a rule: they are chosen by the extension, so a file
//!   that flips between the two across a base / head pair keeps its keys.
//! - **`.c` only**: a function declaration without a body (a prototype, also
//!   `extern`) is header-ish like a C++ forward declaration, and a function
//!   key never gets overload parameter types (a repeated name is `#2`).
//!   `.h` keeps C++'s: a prototype is a `func` unit.
//! - **`macro` from the C grammar** ([`c_macro_shape`]): `TEST_IMPL(x) { … }`
//!   is read by `tree-sitter-c` as a function whose type is `TEST_IMPL` and
//!   whose declarator is `(x)` (one plain identifier, not an initializer); a type
//!   argument (`TEST_IMPL(unsigned int)`, `TEST_IMPL(const char *)`) is a
//!   `macro_type_specifier` followed by a top-level block
//!   ([`classify_macro_type`]). Both become the same `macro` unit as C++'s
//!   `TEST(Suite, Name) { … }`; the first is exempt from the silent-misread
//!   check. K&R parameter declarations, `...` and lowercase macros in front
//!   of a declaration (`ossl_inline int f(void)`) need nothing special: the
//!   first two are ordinary function declarators, the third is a short
//!   tolerated error outside a body.
//! - **Stray blocks** (the C grammar only; the C++ grammar keeps its
//!   reading, proven on real repositories): a top-level block that no unit
//!   took would ride into the previous unit unseen, so it is a [`ParseError`]
//!   (the next grammar gets the file): a block after a `macro_type_specifier`
//!   whose name is not a macro word, after a call that is neither a macro
//!   word nor has a string argument (doctest's `TEST_CASE("x")`), and any
//!   other top-level `compound_statement`.
//!
//! ## Same-line join
//!
//! A unit starting on the line the previous one syntactically ends on folds
//! into it ([`partition::merge_same_line`]), as for C#.
use std::cell::RefCell;
use std::collections::HashMap;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, RawUnit, SameLineUnit, UnitSpec, clamp_header_end, collapse_ws, end_line,
    find_child_kind, maybe_span, merge_same_line, start_line, strip_whitespace,
};
use crate::{Decl, DeclKind, NameSpan, ParseError};

type Res<T> = Result<T, ParseError>;

/// Which tree-sitter grammar a source is read with.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Grammar {
    Cpp,
    C,
}

thread_local! {
    /// `tree_sitter::Parser` is not `Send`, so each thread gets its own,
    /// built once and reused (see [`go::PARSER`](crate::go)). One per grammar.
    static CPP_PARSER: RefCell<Parser> = RefCell::new(new_parser(Grammar::Cpp));
    static C_PARSER: RefCell<Parser> = RefCell::new(new_parser(Grammar::C));
}

fn new_parser(grammar: Grammar) -> Parser {
    let mut parser = Parser::new();
    match grammar {
        Grammar::Cpp => parser
            .set_language(&tree_sitter_cpp::LANGUAGE.into())
            .expect("tree-sitter-cpp grammar failed to load"),
        Grammar::C => parser
            .set_language(&tree_sitter_c::LANGUAGE.into())
            .expect("tree-sitter-c grammar failed to load"),
    }
    parser
}

fn parse_with(grammar: Grammar, pre: &[u8]) -> Option<tree_sitter::Tree> {
    match grammar {
        Grammar::Cpp => CPP_PARSER.with(|p| p.borrow_mut().parse(pre, None)),
        Grammar::C => C_PARSER.with(|p| p.borrow_mut().parse(pre, None)),
    }
}

/// Rules for [`type_span`](crate::type_span): the type specifiers, C and C++
/// alike. Only a specifier with a body and a name counts (a forward
/// declaration or an anonymous `struct { ... } x;` is not a type head).
/// Syntax errors follow [`decls_with`]'s policy.
const TYPES: crate::type_decl::TypeTable = crate::type_decl::TypeTable {
    kinds: &[
        "class_specifier",
        "struct_specifier",
        "union_specifier",
        "enum_specifier",
    ],
    name: type_name,
    tolerate_errors: None,
    end_line: crate::partition::end_line,
};

fn type_name(node: Node) -> Option<Node> {
    node.child_by_field_name("body")?;
    node.child_by_field_name("name").filter(|n| !n.is_missing())
}

/// [`type_span`](crate::type_span) with the grammars tried in order, like
/// [`decls_impl`]: the first grammar that does not degrade the file answers.
fn type_span_impl(
    src: &[u8],
    line: u32,
    character: usize,
    grammars: &[Grammar],
) -> Option<(u32, u32)> {
    partition::validate_text(src).ok()?;
    let pre = preprocess(src);
    for &grammar in grammars {
        let accepted = std::cell::Cell::new(false);
        let found = crate::type_decl::find_with(
            &TYPES,
            src,
            line,
            character,
            || parse_with(grammar, &pre),
            |root| {
                let ok = root.kind() == "translation_unit"
                    && errors_tolerated(root, &pre, false)
                    && !reads_silently_wrong(root, &pre);
                accepted.set(ok);
                ok
            },
        );
        if accepted.get() {
            return found;
        }
    }
    None
}

/// [`crate::Language`] implementation for the C++ extensions other than
/// `.h`, backed by `tree-sitter-cpp` only (a file that does not parse is not
/// retried with the C grammar).
pub struct CppLanguage;

/// `.h`: read as C++, and as C when the C++ grammar degrades the file (a C
/// header that uses `new` / `class` as names). The rules are C++'s either way.
pub struct CHeaderLanguage;

/// `.c` ([`crate::is_c_path`]): read with `tree-sitter-c`, and with
/// `tree-sitter-cpp` when the C grammar degrades the file. The C++ rules plus
/// the `.c`-only ones (docs/design.md §4, "C") apply either way.
pub struct CLanguage;

impl crate::Language for CppLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_cpp::LANGUAGE.into())
    }

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        call_sites_impl(src, lines, &[Grammar::Cpp])
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_impl(src, &[Grammar::Cpp], false)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        type_span_impl(src, line, character, &[Grammar::Cpp])
    }
}

impl crate::Language for CHeaderLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_cpp::LANGUAGE.into())
    }

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        call_sites_impl(src, lines, &[Grammar::Cpp, Grammar::C])
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_impl(src, &[Grammar::Cpp, Grammar::C], false)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        type_span_impl(src, line, character, &[Grammar::Cpp, Grammar::C])
    }
}

impl crate::Language for CLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_c::LANGUAGE.into())
    }

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        call_sites_impl(src, lines, &[Grammar::C, Grammar::Cpp])
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_impl(src, &[Grammar::C, Grammar::Cpp], true)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        type_span_impl(src, line, character, &[Grammar::C, Grammar::Cpp])
    }
}

/// The call sites on `lines` (docs/design.md §72, Issues #1277 and #1278),
/// reading the preprocessed text with each grammar in turn like
/// [`decls_impl`]: the first grammar that does not degrade the file answers,
/// and when none does the first grammar's tree is used (what is outside its
/// `ERROR` nodes is still read). `preprocess` keeps every byte offset and line
/// break, so positions are counted in the original `src`; a name is never in a
/// blanked part, so its columns agree.
fn call_sites_impl(
    src: &[u8],
    lines: &std::collections::BTreeSet<u32>,
    grammars: &[Grammar],
) -> Vec<crate::CallSite> {
    if lines.is_empty() || partition::validate_text(src).is_err() {
        return Vec::new();
    }
    let pre = preprocess(src);
    crate::call_sites::collect(
        src,
        lines,
        || {
            let mut first = None;
            for &grammar in grammars {
                let tree = parse_with(grammar, &pre)?;
                let root = tree.root_node();
                let ok = root.kind() == "translation_unit"
                    && errors_tolerated(root, &pre, false)
                    && !reads_silently_wrong(root, &pre);
                if ok {
                    return Some(tree);
                }
                first.get_or_insert(tree);
            }
            first
        },
        |n| cpp_call_name(n, &pre),
    )
}

/// Casts, `typeid`, `noexcept(…)` and the static assertions look like calls to
/// the grammar but are not (§72).
fn is_keyword_call(w: &[u8]) -> bool {
    matches!(
        w,
        b"static_cast"
            | b"dynamic_cast"
            | b"const_cast"
            | b"reinterpret_cast"
            | b"typeid"
            | b"noexcept"
            | b"static_assert"
            | b"_Static_assert"
    )
}

/// The identifier a qualified name ends in (`A::B::f` is `f`, `A::template
/// f<T>` is `f`), following the `name` field down. `types` also accepts a
/// `type_identifier` / `template_type` (the type of a `new` or a braced
/// construction). Anything else (`operator+`, `~Foo`) is not named.
fn cpp_qualified_name(mut n: Node, types: bool) -> Option<Node> {
    loop {
        // `A::template f()` has two `name` children; the last named one wins.
        let mut cursor = n.walk();
        let next = n
            .children_by_field_name("name", &mut cursor)
            .filter(|c| c.is_named())
            .last()?;
        match next.kind() {
            "qualified_identifier" => n = next,
            // `p->ns::f()`: the member's qualified name ends in a field.
            "identifier" | "field_identifier" => return Some(next),
            "type_identifier" if types => return Some(next),
            "template_function" | "template_method" => return next.child_by_field_name("name"),
            "template_type" if types => return next.child_by_field_name("name"),
            "dependent_name" => {
                let inner = next.named_child(0)?;
                return match inner.kind() {
                    "template_function" | "template_method" => inner.child_by_field_name("name"),
                    "template_type" if types => inner.child_by_field_name("name"),
                    _ => None,
                };
            }
            _ => return None,
        }
    }
}

/// The name of the type in a `new` or a braced construction.
fn cpp_type_name(ty: Node) -> Option<Node> {
    match ty.kind() {
        "type_identifier" => Some(ty),
        "template_type" => ty
            .child_by_field_name("name")
            .filter(|n| n.kind() == "type_identifier"),
        "qualified_identifier" => cpp_qualified_name(ty, true),
        _ => None,
    }
}

/// Whether `node` (a `call_expression`) is in the condition of a `#if` /
/// `#elif` or the operand of an `#include` (`defined(X)`, `#if FOO(1)`), or in
/// a GNU `__attribute__((…))` / `[[…]]` attribute (`format(printf, 1, 2)`):
/// climbs only through the expression kinds those are made of, so the walk is
/// short and stops at the first statement or declaration.
fn in_preproc_or_attribute(node: Node) -> bool {
    let mut n = node;
    while let Some(p) = n.parent() {
        match p.kind() {
            "preproc_if" | "preproc_elif" | "preproc_include" | "attribute_specifier"
            | "attribute" => return true,
            "call_expression"
            | "argument_list"
            | "parenthesized_expression"
            | "binary_expression"
            | "unary_expression"
            | "conditional_expression"
            | "comma_expression"
            // The grammar's `preproc_*_expression` aliases come out as the
            // plain kinds above, so they are not listed.
            | "preproc_defined" => n = p,
            _ => return false,
        }
    }
    false
}

/// The identifier that names the call `node` makes, for
/// [`crate::call_sites::collect`] (docs/design.md §72): a `call_expression`
/// on a name, a member (`a.f()`, `p->f()`, `a.get<0>()`), a qualified name or
/// a template function; a `new` of a named type; a braced construction
/// `Foo{1}`. Casts, `typeid`, operators, destructors, `int(x)`, a callee that
/// is itself an expression, and anything in a `#if` / `#include` are not
/// named.
fn cpp_call_name<'a>(node: Node<'a>, src: &[u8]) -> Option<Node<'a>> {
    let name = match node.kind() {
        "call_expression" => {
            // `a.operator+(b)` is read as a call to `a` with an `ERROR`
            // child, and `a.B::~B()` puts the `~` in an `ERROR` inside the
            // callee: not calls to trust.
            if node.children(&mut node.walk()).any(|c| c.is_error()) {
                return None;
            }
            let callee = node.child_by_field_name("function")?;
            // Only the member's own name is checked for a field expression:
            // an ERROR in its object (an earlier link of `b.add(x y).build()`)
            // is that call's, not this one's.
            let broken = if callee.kind() == "field_expression" {
                callee
                    .child_by_field_name("field")
                    .is_some_and(|f| f.has_error())
            } else {
                callee.has_error()
            };
            if broken {
                return None;
            }
            // `void f(void) MACRO(1);`: a declarator's trailing macro.
            if node
                .parent()
                .is_some_and(|p| p.kind() == "function_declarator")
            {
                return None;
            }
            match callee.kind() {
                "identifier" => callee,
                "template_function" => callee.child_by_field_name("name")?,
                "qualified_identifier" => cpp_qualified_name(callee, false)?,
                "field_expression" => {
                    let field = callee.child_by_field_name("field")?;
                    match field.kind() {
                        "field_identifier" => field,
                        "template_method" => field.child_by_field_name("name")?,
                        "qualified_identifier" => cpp_qualified_name(field, false)?,
                        "dependent_name" => {
                            let inner = field.named_child(0)?;
                            if inner.kind() != "template_method" {
                                return None;
                            }
                            inner.child_by_field_name("name")?
                        }
                        _ => return None,
                    }
                }
                _ => return None,
            }
        }
        "new_expression" => cpp_type_name(node.child_by_field_name("type")?)?,
        "compound_literal_expression" => cpp_type_name(node.child_by_field_name("type")?)?,
        _ => return None,
    };
    // `operator()` / `operator+` come out as an `operator_name` in a template
    // method or function's `name`; only a plain identifier is a name.
    if !matches!(
        name.kind(),
        "identifier" | "field_identifier" | "type_identifier"
    ) {
        return None;
    }
    if node.kind() == "call_expression" {
        if src
            .get(name.start_byte()..name.end_byte())
            .is_some_and(is_keyword_call)
        {
            return None;
        }
        if in_preproc_or_attribute(node) {
            return None;
        }
    }
    Some(name)
}

/// Reads `src` with each grammar in turn until one does not degrade the file.
/// `c_rules` (decided by the extension, never by which grammar succeeded)
/// switches on the `.c`-only unit rules.
fn decls_impl(src: &[u8], grammars: &[Grammar], c_rules: bool) -> Result<Vec<Decl>, ParseError> {
    partition::validate_text(src)?;
    let pre = preprocess(src);
    for &grammar in grammars {
        if let Ok(decls) = decls_with(src, &pre, grammar, c_rules) {
            return Ok(decls);
        }
    }
    Err(ParseError)
}

fn decls_with(
    src: &[u8],
    pre: &[u8],
    grammar: Grammar,
    c_rules: bool,
) -> Result<Vec<Decl>, ParseError> {
    let tree = parse_with(grammar, pre).ok_or(ParseError)?;
    let root = tree.root_node();
    if root.kind() != "translation_unit"
        || !errors_tolerated(root, pre, false)
        || reads_silently_wrong(root, pre)
    {
        return Err(ParseError);
    }

    let cx = Cx {
        src,
        pre,
        c_rules,
        c_grammar: grammar == Grammar::C,
        depth: std::cell::Cell::new(0),
    };
    let (header_end, mut units) = classify_root(root, &cx)?;
    units = merge_same_line(units);
    apply_overload_types(&mut units);
    let units: Vec<UnitSpec> = units.into_iter().map(|u| u.raw.into_unit_spec()).collect();

    partition::build_decls(
        src,
        HeaderSpec {
            name: String::new(),
            syntactic_end: header_end,
        },
        units,
    )
}

// --- preprocessing (position-preserving blanking) ---

/// Lines of a `#`-directive being scanned: `#if` / `#elif` (where
/// `__has_include(<x>)` is rewritten) or any other directive (left alone).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Directive {
    None,
    If,
    Other,
}

/// Words that mark an attribute / export / thread-safety macro when they
/// occur inside an all-caps identifier (`ABSL_ATTRIBUTE_LIFETIME_BOUND`,
/// `Q_CORE_EXPORT`, `GUARDED_BY`, `FMT_API`, `QT_DEPRECATED_X`, ...).
const ATTR_MACRO_PARTS: &[&str] = &[
    "ATTRIBUTE",
    "GUARDED_BY",
    "LOCKS_EXCLUDED",
    "LOCK_EXCLUDED",
    "LOCKS_REQUIRED",
    "LOCK_REQUIRED",
    "LOCK_RETURNED",
    "EXCLUSIVE_LOCK",
    "SHARED_LOCK",
    "LIFETIME_BOUND",
    "NO_THREAD_SAFETY",
    "NOINLINE",
    "NO_INLINE",
    "NORETURN",
    "CONSTINIT",
    "MUST_USE_RESULT",
    "REQUIRED_RESULT",
    "NODISCARD",
    "DEPRECATED",
    "ALWAYS_INLINE",
    "FORCE_INLINE",
    "NO_UNIQUE_ADDRESS",
    "NO_SANITIZE",
    "ACQUIRE",
    "RELEASE",
    "REQUIRE_EXPLICIT_INIT",
    "INLINE_TEMPLATE",
    "OUTOFLINE_TEMPLATE",
    "DECL_",
    "_EXPORT",
    "_API",
    "_DLL",
    "INVOKABLE",
];

/// Qt's own markers that are not covered by [`ATTR_MACRO_PARTS`].
const QT_MARKERS: &[&str] = &[
    "Q_SLOT",
    "Q_SIGNAL",
    "Q_SLOTS",
    "Q_SIGNALS",
    "Q_NEVER_INLINE",
    "Q_IMPLICIT",
];

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
}

/// An all-caps identifier of at least two characters (`Q_OBJECT`, `TEST`).
fn is_macro_word(w: &[u8]) -> bool {
    w.len() >= 2
        && w[0].is_ascii_uppercase()
        && w.iter()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == b'_')
}

fn is_attr_macro(w: &[u8]) -> bool {
    if !is_macro_word(w) {
        return false;
    }
    let Ok(s) = std::str::from_utf8(w) else {
        return false;
    };
    QT_MARKERS.contains(&s) || ATTR_MACRO_PARTS.iter().any(|p| s.contains(p))
}

fn blank(out: &mut [u8], from: usize, to: usize) {
    for b in &mut out[from..to] {
        if *b != b'\n' && *b != b'\r' {
            *b = b' ';
        }
    }
}

/// `i` is the index of an opening quote: the index just past the closing one,
/// or the index of the line's end when the literal is not closed there.
fn skip_quoted(src: &[u8], i: usize, quote: u8) -> usize {
    let mut j = i + 1;
    while j < src.len() {
        match src[j] {
            b'\\' => j += 2,
            b'\n' => return j,
            c if c == quote => return j + 1,
            _ => j += 1,
        }
    }
    src.len()
}

/// `i` is just past the opening `"` of a raw string literal: the index just
/// past its closing `)delim"`.
fn skip_raw_string(src: &[u8], i: usize) -> usize {
    let mut j = i;
    while j < src.len() && src[j] != b'(' && src[j] != b'\n' && j - i < 16 {
        j += 1;
    }
    if j >= src.len() || src[j] != b'(' {
        return j;
    }
    let mut close = vec![b')'];
    close.extend_from_slice(&src[i..j]);
    close.push(b'"');
    let mut k = j + 1;
    while k + close.len() <= src.len() {
        if src[k..k + close.len()] == close[..] {
            return k + close.len();
        }
        k += 1;
    }
    src.len()
}

/// `open` is the index of a `(`: the index just past its matching `)`.
/// Strings and char literals are skipped. `None` when the parenthesis is not
/// closed within a few thousand bytes, or the group contains a `;` / `{` /
/// `}` (not a macro's arguments), or (when `multiline` is false) a newline.
fn balanced_end(src: &[u8], open: usize, multiline: bool) -> Option<usize> {
    let mut depth = 0usize;
    let mut j = open;
    while j < src.len() && j - open < 4000 {
        match src[j] {
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(j + 1);
                }
            }
            b'"' | b'\'' => {
                j = skip_quoted(src, j, src[j]);
                continue;
            }
            b'\n' if !multiline => return None,
            b';' | b'{' | b'}' => return None,
            _ => {}
        }
        j += 1;
    }
    None
}

fn skip_spaces(src: &[u8], mut i: usize) -> usize {
    while i < src.len() && (src[i] == b' ' || src[i] == b'\t') {
        i += 1;
    }
    i
}

fn skip_whitespace(src: &[u8], mut i: usize) -> usize {
    while i < src.len() && src[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

/// The identifier starting at `i`, as a range.
fn word_at(src: &[u8], i: usize) -> Option<(usize, usize)> {
    if i >= src.len() || !is_ident_start(src[i]) {
        return None;
    }
    let mut j = i;
    while j < src.len() && is_ident_byte(src[j]) {
        j += 1;
    }
    Some((i, j))
}

/// Overwrites the macro shapes `tree-sitter-cpp` cannot read with spaces, in
/// place (same length, newlines kept), so positions and line numbers do not
/// move. One pass over the source; strings, character literals and comments
/// are skipped, and nothing on a `#` line is touched except
/// `__has_include(…)` and friends in `#if` / `#elif`. The shapes (docs/
/// design.md §4, "C++", p1):
///
/// 1. a line that is just an all-caps identifier with an optional balanced
///    `( … )` (`QT_BEGIN_NAMESPACE`, `Q_OBJECT`, a multi-line
///    `Q_PROPERTY(…)`), not ending in `;` and not followed by a line that
///    starts with `{` (`TEST(A, B)` + `{` is a function definition);
/// 2. all-caps identifiers between `class` / `struct` / `union` / `enum`
///    and the name of a type definition (`class Q_CORE_EXPORT QFoo {`; see
///    [`blank_class_macros`] for what separates it from `struct FOO g;`);
/// 3. `__has_include(…)` / `__has_cpp_attribute(…)` and the like in `#if` /
///    `#elif`, replaced by `1`;
/// 4. attribute / export / thread-safety macros in a declaration
///    ([`is_attr_macro`]), with their parenthesized arguments — never a
///    name after `class` / `struct`, the callee of a statement, or an
///    argument of one;
/// 5. Qt's `signals:` / `Q_SIGNALS:` (turned into `public:`) and the
///    `slots` / `Q_SLOTS` after an access specifier;
/// 6. a qualifier word between a `*` / `&` and a declarator name
///    (`T* absl_nonnull p`).
///
/// Rule 1 does not apply inside an `enum { … }` body (the last enumerator
/// may stand alone on its line).
///
/// Which macro names exist is never listed (Qt alone has dozens): shape
/// decides.
fn preprocess(src: &[u8]) -> Vec<u8> {
    let mut out = src.to_vec();
    let n = src.len();
    let mut i = 0;
    let mut line_start = true;
    let mut dir = Directive::None;
    let mut prev_word: &[u8] = b"";
    // The last significant byte before this token (0 at the start), to tell
    // the start of a statement from the middle of one.
    let mut last_byte = 0u8;
    // End of the enclosing `enum { … }` body, and of the arguments of a
    // statement-level macro call (`TEST(FOO_API, Bar)`): rules 1 and 4 leave
    // those alone.
    let mut enum_end = 0usize;
    let mut args_end = 0usize;
    while i < n {
        let c = src[i];
        match c {
            b'\n' => {
                let continued = (i >= 1 && src[i - 1] == b'\\')
                    || (i >= 2 && src[i - 1] == b'\r' && src[i - 2] == b'\\');
                if !continued {
                    dir = Directive::None;
                    line_start = true;
                }
                i += 1;
            }
            b' ' | b'\t' | b'\r' | 0x0b | 0x0c => i += 1,
            b'/' if src.get(i + 1) == Some(&b'/') => {
                while i < n && src[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if src.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < n && !(src[i] == b'*' && src[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(n);
            }
            b'"' | b'\'' => {
                i = skip_quoted(src, i, c);
                line_start = false;
                last_byte = b'"';
            }
            b'#' if line_start && dir == Directive::None => {
                let mut j = skip_spaces(src, i + 1);
                let a = j;
                while j < n && src[j].is_ascii_alphabetic() {
                    j += 1;
                }
                dir = if matches!(&src[a..j], b"if" | b"elif") {
                    Directive::If
                } else {
                    Directive::Other
                };
                i = j;
                line_start = false;
                last_byte = b'#';
            }
            b'0'..=b'9' => {
                while i < n
                    && (is_ident_byte(src[i])
                        || src[i] == b'.'
                        || (src[i] == b'\'' && i + 1 < n && is_ident_byte(src[i + 1]))
                        || ((src[i] == b'+' || src[i] == b'-')
                            && matches!(src[i - 1], b'e' | b'E' | b'p' | b'P')))
                {
                    i += 1;
                }
                line_start = false;
                last_byte = b'0';
            }
            _ if is_ident_start(c) => {
                let (a, b) = word_at(src, i).expect("identifier start");
                let w = &src[a..b];
                i = b;
                // A raw string literal: `R"x( … )x"`.
                if i < n && src[i] == b'"' && matches!(w, b"R" | b"u8R" | b"uR" | b"UR" | b"LR") {
                    i = skip_raw_string(src, i + 1);
                    line_start = false;
                    last_byte = b'"';
                    continue;
                }
                let stmt_start = line_start || matches!(last_byte, 0 | b';' | b'{' | b'}');
                let after_ptr = matches!(last_byte, b'*' | b'&');
                let was_line_start = line_start && a >= enum_end;
                line_start = false;
                last_byte = b'a';
                match dir {
                    Directive::If => {
                        if w.starts_with(b"__has_") {
                            let open = skip_spaces(src, b);
                            if open < n
                                && src[open] == b'('
                                && let Some(e) = balanced_end(src, open, false)
                            {
                                blank(&mut out, a, e);
                                out[a] = b'1';
                                i = e;
                            }
                        }
                    }
                    Directive::Other => {}
                    Directive::None => {
                        let open = skip_spaces(src, b);
                        let call = open < n && src[open] == b'(';
                        let in_args = a < args_end;
                        if stmt_start
                            && call
                            && is_macro_word(w)
                            && let Some(e) = balanced_end(src, open, true)
                        {
                            args_end = e;
                        }
                        if w == b"enum"
                            && let Some(e) = enum_body_end(src, b)
                        {
                            enum_end = e;
                        }
                        let ctx = WordContext {
                            was_line_start,
                            statement_call: stmt_start && call,
                            in_args,
                            after_ptr,
                        };
                        i = preprocess_word(src, &mut out, w, a, b, &ctx, prev_word);
                    }
                }
                prev_word = w;
            }
            _ => {
                line_start = false;
                last_byte = c;
                i += 1;
            }
        }
    }
    out
}

/// Where a word sits, for [`preprocess_word`].
struct WordContext {
    /// First token on its line (and not inside an `enum` body).
    was_line_start: bool,
    /// Starts a statement and is followed by `(`: a call or a macro
    /// invocation, never an attribute.
    statement_call: bool,
    /// Inside the arguments of such a call.
    in_args: bool,
    /// Right after a `*` / `&`.
    after_ptr: bool,
}

/// Words that may sit between a `*` / `&` and a declarator name (or start an
/// expression after one), so a word in that place is not a qualifier macro.
fn is_qualifier_keyword(w: &[u8]) -> bool {
    matches!(
        w,
        b"const"
            | b"volatile"
            | b"restrict"
            | b"__restrict"
            | b"__restrict__"
            | b"noexcept"
            | b"override"
            | b"final"
            | b"operator"
            | b"new"
            | b"delete"
            | b"sizeof"
            | b"typename"
            | b"class"
            | b"struct"
            | b"union"
            | b"enum"
            | b"unsigned"
            | b"signed"
            | b"long"
            | b"short"
            | b"int"
            | b"char"
            | b"bool"
            | b"float"
            | b"double"
            | b"void"
            | b"auto"
            | b"decltype"
            | b"static"
            | b"extern"
            | b"inline"
            | b"constexpr"
            | b"mutable"
            | b"and"
            | b"or"
            | b"not"
            | b"not_eq"
            | b"and_eq"
            | b"or_eq"
            | b"xor_eq"
            | b"xor"
            | b"bitand"
            | b"bitor"
            | b"compl"
            | b"requires"
            | b"throw"
            | b"co_await"
            | b"return"
    )
}

/// `pos` is just past an `enum` keyword: the index of the `}` closing its
/// body, if it has one (`enum E : int { … }`, not `enum E e;`).
fn enum_body_end(src: &[u8], pos: usize) -> Option<usize> {
    let mut j = pos;
    while j < src.len() && j - pos < 200 {
        match src[j] {
            b'{' => break,
            b';' | b'(' | b')' | b'=' | b'}' => return None,
            _ => j += 1,
        }
    }
    if j >= src.len() || src[j] != b'{' {
        return None;
    }
    let mut depth = 0usize;
    while j < src.len() {
        match src[j] {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(j);
                }
            }
            b'"' | b'\'' => {
                j = skip_quoted(src, j, src[j]);
                continue;
            }
            _ => {}
        }
        j += 1;
    }
    None
}

/// The macro rules for one identifier `src[a..b]` outside any directive.
/// Returns where scanning resumes (`b`, or past what was blanked).
fn preprocess_word(
    src: &[u8],
    out: &mut [u8],
    w: &[u8],
    a: usize,
    b: usize,
    ctx: &WordContext,
    prev_word: &[u8],
) -> usize {
    let n = src.len();
    let was_line_start = ctx.was_line_start;
    // (2) `class Q_CORE_EXPORT QFoo`.
    if matches!(w, b"class" | b"struct" | b"union" | b"enum") {
        blank_class_macros(src, out, b, w == b"enum");
        return b;
    }
    // (5) Qt's keywords.
    let next = skip_spaces(src, b);
    let colon_follows = next < n && src[next] == b':' && src.get(next + 1) != Some(&b':');
    if colon_follows {
        if was_line_start && matches!(w, b"signals" | b"Q_SIGNALS") {
            out[a..a + 6].copy_from_slice(b"public");
            blank(out, a + 6, b);
            return b;
        }
        if matches!(w, b"slots" | b"Q_SLOTS")
            && matches!(prev_word, b"public" | b"protected" | b"private")
        {
            blank(out, a, b);
            return b;
        }
    }
    // (6) A qualifier macro between a pointer / reference declarator and the
    // name it declares (`T* absl_nonnull p`, `char* RESTRICT q`): an
    // identifier that is neither a keyword nor followed by anything but
    // another identifier.
    if ctx.after_ptr
        && !is_qualifier_keyword(w)
        && let Some((c, d)) = word_at(src, skip_whitespace(src, b))
        && !is_qualifier_keyword(&src[c..d])
    {
        blank(out, a, b);
        return b;
    }
    if !is_macro_word(w) {
        return b;
    }
    // A type that is spelled like a macro (`LOCKMODE`, `STACK_OF(X509_INFO)`,
    // `X509_ATTRIBUTE *`) in front of a function definition is not a macro.
    if is_return_type(src, b) {
        return b;
    }
    // (1) a line of its own.
    if was_line_start && let Some(e) = blank_macro_line(src, out, a, b) {
        return e;
    }
    // (4) attribute macros. Not a name (`struct RELEASE_INFO`), a statement
    // (`REGISTER_API(bar);`) or an argument (`TEST(FOO_API, Bar)`).
    if is_attr_macro(w)
        && !ctx.statement_call
        && !ctx.in_args
        && !matches!(prev_word, b"class" | b"struct" | b"union" | b"enum")
    {
        let mut e = b;
        let open = skip_spaces(src, b);
        if open < n
            && src[open] == b'('
            && let Some(close) = balanced_end(src, open, false)
        {
            e = close;
        }
        blank(out, a, e);
        return e;
    }
    b
}

/// Whether the macro-looking word ending at `b` (with its balanced `( … )`,
/// if any) is the return type of a function definition: after it, on a later
/// line or after a `*` / `&`, comes a lowercase-ish name (not itself a macro
/// word), its parameter list and a `{` — `LOCKMODE` / `lk(List *l)` / `{`, a
/// line of just `STACK_OF(X509_INFO)` before the function's name,
/// `X509_ATTRIBUTE *g(int loc) {`. A macro in front of a declaration on the
/// same line (`FMT_API foo(int) {`, no `*`) and anything that is not
/// followed by a function body stay macros.
fn is_return_type(src: &[u8], b: usize) -> bool {
    let n = src.len();
    let mut e = b;
    let open = skip_spaces(src, b);
    if open < n && src[open] == b'(' {
        match balanced_end(src, open, true) {
            Some(close) => e = close,
            None => return false,
        }
    }
    let mut q = skip_whitespace(src, e);
    let mut separated = src[e..q].contains(&b'\n');
    while q < n && matches!(src[q], b'*' | b'&') {
        separated = true;
        q = skip_whitespace(src, q + 1);
    }
    if !separated {
        return false;
    }
    let Some((a, c)) = word_at(src, q) else {
        return false;
    };
    // A control statement (`if (x) {`) after a macro line inside a body is
    // not a function's name.
    if is_macro_word(&src[a..c])
        || std::str::from_utf8(&src[a..c]).is_ok_and(|w| {
            STATEMENT_WORDS.contains(&w)
                || matches!(w, "catch" | "alignof" | "_Static_assert" | "defined")
        })
    {
        return false;
    }
    let open = skip_spaces(src, c);
    if open >= n || src[open] != b'(' {
        return false;
    }
    let Some(close) = balanced_end(src, open, true) else {
        return false;
    };
    let after = skip_whitespace(src, close);
    after < n && src[after] == b'{'
}

/// Rule 1: the macro word at `a..b` (first on its line) is blanked with its
/// balanced `( … )` when nothing but a comment follows on the closing line
/// and the next non-blank line does not start with `{`. Returns the index
/// just past what was blanked.
fn blank_macro_line(src: &[u8], out: &mut [u8], a: usize, b: usize) -> Option<usize> {
    let n = src.len();
    let mut e = b;
    let open = skip_spaces(src, b);
    if open < n && src[open] == b'(' {
        e = balanced_end(src, open, true)?;
    }
    let rest = skip_spaces(src, e);
    let mut r = rest;
    if rest < n && src[rest] == b'/' && src.get(rest + 1) == Some(&b'/') {
        while r < n && src[r] != b'\n' {
            r += 1;
        }
    } else if rest < n && src[rest] != b'\n' && src[rest] != b'\r' {
        return None;
    }
    let next = skip_whitespace(src, r);
    if next < n && src[next] == b'{' {
        return None;
    }
    blank(out, a, e);
    Some(e)
}

/// Rule 2: blanks the all-caps macro words (with their `( … )`) between a
/// `class` / `struct` / `union` / `enum [class|struct]` keyword ending at
/// `pos` and the name that follows — but only when that name starts a type
/// definition: it is followed by `{`, `:`, `<` or `final` (or, for a macro
/// that is an attribute / export word, `;`). `struct FOO_INFO g_info;` and
/// `enum MODE g_mode = A;` declare a variable of a type named `FOO_INFO` /
/// `MODE` and are left alone.
fn blank_class_macros(src: &[u8], out: &mut [u8], pos: usize, is_enum: bool) {
    let n = src.len();
    let mut p = skip_whitespace(src, pos);
    if is_enum
        && let Some((a, b)) = word_at(src, p)
        && matches!(&src[a..b], b"class" | b"struct")
    {
        p = skip_whitespace(src, b);
    }
    // The macro-looking words seen so far, as `(from, to)` ranges.
    let mut spans: Vec<(usize, usize)> = Vec::new();
    loop {
        // An attribute `[[nodiscard]]` may sit in front of the name.
        if src[p.min(n.saturating_sub(1))..].starts_with(b"[[") {
            let Some(close) = src[p..].windows(2).position(|w| w == b"]]") else {
                return;
            };
            p = skip_whitespace(src, p + close + 2);
            continue;
        }
        let Some((a, b)) = word_at(src, p) else {
            return;
        };
        let mut e = b;
        let open = skip_spaces(src, b);
        if open < n && src[open] == b'(' {
            match balanced_end(src, open, false) {
                Some(close) => e = close,
                None => return,
            }
        }
        let mut r = skip_whitespace(src, e);
        // `class MACRO [[nodiscard]] Name`: attributes may come in between.
        while src[r.min(n.saturating_sub(1))..].starts_with(b"[[") {
            let Some(close) = src[r..].windows(2).position(|w| w == b"]]") else {
                return;
            };
            r = skip_whitespace(src, r + close + 2);
        }
        match word_at(src, r) {
            // Another word follows, so this one is a macro, not the name.
            Some((c, d)) if !matches!(&src[c..d], b"final" | b"override") => {
                if !is_macro_word(&src[a..b]) {
                    return;
                }
                spans.push((a, e));
                p = r;
            }
            // This word is the name; what follows it decides.
            _ => {
                let follower = src.get(r).copied();
                let attr = spans
                    .iter()
                    .any(|&(x, _)| word_at(src, x).is_some_and(|(f, t)| is_attr_macro(&src[f..t])));
                let definition = match follower {
                    Some(b'{') | Some(b'<') => true,
                    Some(b':') => src.get(r + 1) != Some(&b':'),
                    Some(b';') => attr,
                    Some(_) => word_at(src, r).is_some(),
                    None => false,
                };
                if definition {
                    for (x, y) in spans {
                        blank(out, x, y);
                    }
                }
                return;
            }
        }
    }
}

// --- syntax errors ---

/// The node kinds inside which an `ERROR` / `MISSING` node counts as being in
/// a body (the member-function bodies of a class are `compound_statement`s
/// too).
const BODY_KINDS: &[&str] = &[
    "compound_statement",
    "initializer_list",
    "argument_list",
    "lambda_expression",
    "field_initializer_list",
];

/// A syntax error outside a body spanning more lines than this degrades the
/// file.
const MAX_OUTSIDE_ERROR_LINES: usize = 5;

/// Whether every `ERROR` / `MISSING` node under `node` is tolerated — see
/// this module's doc ("Syntax errors"). Subtrees without any error are not
/// walked.
///
/// Iterative, with an explicit stack: a syntax error can make the tree tens
/// of thousands of levels deep (an unclosed `(` followed by a long
/// expression), which a recursive walk would turn into a stack overflow.
fn errors_tolerated(node: Node, pre: &[u8], in_body: bool) -> bool {
    let mut stack = vec![(node, in_body)];
    while let Some((node, in_body)) = stack.pop() {
        if !node.has_error() {
            continue;
        }
        if node.is_error() || node.is_missing() {
            if !error_tolerated(node, pre, in_body) {
                return false;
            }
            continue;
        }
        let in_body = in_body || BODY_KINDS.contains(&node.kind());
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor).map(|c| (c, in_body)));
    }
    true
}

fn error_tolerated(node: Node, pre: &[u8], in_body: bool) -> bool {
    let raw = String::from_utf8_lossy(&pre[node.byte_range()]);
    let text = strip_comments(&raw);
    if in_body {
        // A misread that runs on past the end of the body would fold the
        // declarations after it into this unit. An error that starts at
        // column 0 starts a line of its own, so its first line counts too.
        let skip = usize::from(node.start_position().column != 0);
        return !text.lines().skip(skip).any(decl_start);
    }
    if node.is_missing() {
        return missing_tolerated(node);
    }
    let lines = node.end_position().row - node.start_position().row + 1;
    lines <= MAX_OUTSIDE_ERROR_LINES
        && !text.lines().any(decl_start)
        && !has_declaration_word(&text)
}

/// Whether `missing` is the absent name of an anonymous enum with an
/// underlying type (`enum : uint32_t { A };`, which the grammar reads with a
/// MISSING `type_identifier` as the name): a `base`, a body and no `class` /
/// `struct` keyword. With the keyword (`enum class [[nodiscard]] E { A };`) a
/// name is lost.
fn is_unnamed_enum_name(spec: Node, missing: Node) -> bool {
    if spec.kind() != "enum_specifier"
        || spec.child_by_field_name("base").is_none()
        || spec.child_by_field_name("body").is_none()
        || spec
            .child_by_field_name("name")
            .is_none_or(|n| n.id() != missing.id())
    {
        return false;
    }
    let mut cursor = spec.walk();
    !spec
        .children(&mut cursor)
        .any(|c| matches!(c.kind(), "class" | "struct"))
}

/// Whether a MISSING token outside a body is harmless: only a `;` or a `}`
/// (a macro call without its `;`, a block left open at the end of the file).
/// A `;` that the grammar had to invent in the middle of a line, with the next
/// sibling starting on that same line (`int* absl_nonnull p(int x);` read as
/// two statements), means a misread declaration. The exception is doctest's
/// `TEST_CASE("x") { … }`: the call, then a block.
fn missing_tolerated(node: Node) -> bool {
    // A type specifier without its name (`enum class [[nodiscard]] E { A };`
    // reads as a variable `E`) is a misread.
    if let Some(parent) = node.parent()
        && is_type_spec(parent.kind())
    {
        return is_unnamed_enum_name(parent, node);
    }
    match node.kind() {
        "}" => true,
        ";" => {
            let Some(parent) = node.parent() else {
                return true;
            };
            let row = node.start_position().row;
            let mut next = parent.next_sibling();
            while next.is_some_and(|n| n.kind() == "comment") {
                next = next.and_then(|n| n.next_sibling());
            }
            match next {
                Some(n) if n.start_position().row == row => {
                    parent.kind() == "expression_statement" && n.kind() == "compound_statement"
                }
                _ => true,
            }
        }
        _ => true,
    }
}

/// `text` without `//` and `/* */` comments.
fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find(['/']) {
        out.push_str(&rest[..i]);
        let after = &rest[i..];
        if after.starts_with("//") {
            rest = after.find('\n').map_or("", |j| &after[j..]);
        } else if after.starts_with("/*") {
            match after.find("*/") {
                Some(j) => {
                    out.push(' ');
                    rest = &after[j + 2..];
                }
                None => rest = "",
            }
        } else {
            out.push('/');
            rest = &after[1..];
        }
    }
    out.push_str(rest);
    out
}

/// Whether an error's text mentions a declaration keyword anywhere.
fn has_declaration_word(text: &str) -> bool {
    text.split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .any(|w| {
            matches!(
                w,
                "class" | "struct" | "union" | "enum" | "namespace" | "template"
            )
        })
}

/// Words that start a statement or an expression: `return foo(x)` looks like
/// `<type> <name>(` but is a call.
const STATEMENT_WORDS: &[&str] = &[
    "return",
    "if",
    "while",
    "for",
    "switch",
    "else",
    "case",
    "delete",
    "new",
    "throw",
    "co_return",
    "co_await",
    "goto",
    "do",
    "sizeof",
    "using",
    "typedef",
    "decltype",
    "static_assert",
    "and",
    "or",
    "not",
];

/// Specifiers skipped in front of a type when looking for a declaration.
const DECL_SPECIFIERS: &[&str] = &[
    "static",
    "inline",
    "virtual",
    "explicit",
    "constexpr",
    "consteval",
    "extern",
    "friend",
    "const",
    "unsigned",
    "signed",
    "long",
    "short",
];

fn leading_word(s: &str) -> &str {
    let len = s
        .find(|c: char| !(c.is_alphanumeric() || c == '_'))
        .unwrap_or(s.len());
    &s[..len]
}

/// `s`'s leading `[A-Za-z_][\w:]*`.
fn leading_qualified_word(s: &str) -> &str {
    if !s.starts_with(|c: char| c.is_alphabetic() || c == '_') {
        return "";
    }
    let len = s
        .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == ':'))
        .unwrap_or(s.len());
    &s[..len]
}

/// Whether `line` starts a declaration: `class` / `struct` / `union` /
/// `enum` / `namespace`, `template <`, or `<type> <name>(` (with `*` / `&`
/// allowed between, an optional `~`, leading specifiers, and a `<…>`
/// argument list on the type) where the first word is not one of
/// [`STATEMENT_WORDS`]. A false positive only degrades a file, a miss lets a
/// swallowed declaration through, so the check errs towards "declaration".
fn decl_start(line: &str) -> bool {
    let t = line.trim_start();
    let first = leading_word(t);
    if STATEMENT_WORDS.contains(&first) {
        return false;
    }
    if matches!(first, "class" | "struct" | "union" | "namespace" | "enum") {
        return true;
    }
    if first == "template" && t[first.len()..].trim_start().starts_with('<') {
        return true;
    }
    if constructor_or_operator_start(t) {
        return true;
    }
    // Every number of leading specifiers, most first (`long foo(` is a type
    // `long` and a name, not a specifier and a type).
    let mut starts = vec![t];
    let mut rest = t;
    loop {
        let w = leading_word(rest);
        if DECL_SPECIFIERS.contains(&w) && rest[w.len()..].starts_with(char::is_whitespace) {
            rest = rest[w.len()..].trim_start();
            starts.push(rest);
        } else {
            break;
        }
    }
    starts.into_iter().rev().any(type_name_paren)
}

/// `A::A(`, `A::~A(`, `operator==(` and `A::operator==(`: a constructor,
/// destructor or operator, which have no type in front of the name.
fn constructor_or_operator_start(s: &str) -> bool {
    let w = leading_qualified_word(s);
    let rest = &s[w.len()..];
    if let Some(scope) = w.strip_suffix("::") {
        // `A::~A(`
        let Some(after) = rest.strip_prefix('~') else {
            return false;
        };
        let name = leading_word(after);
        return !name.is_empty()
            && scope.rsplit("::").next() == Some(name)
            && after[name.len()..].trim_start().starts_with('(');
    }
    let mut parts = w.rsplit("::");
    let last = parts.next().unwrap_or("");
    if last == "operator" {
        return true;
    }
    rest.trim_start().starts_with('(') && parts.next() == Some(last)
}

/// `<type> [<…>] [\s*&]+ ~? <name> (`.
fn type_name_paren(s: &str) -> bool {
    let ty = leading_qualified_word(s);
    if ty.is_empty() {
        return false;
    }
    let rest = &s[ty.len()..];
    // Candidate ends of an optional `<…>` argument list, last `>` first.
    let mut tails = vec![rest];
    if rest.starts_with('<') {
        let mut ends = Vec::new();
        for (i, c) in rest.char_indices() {
            match c {
                '>' => ends.push(i + 1),
                ';' | '(' | ')' | '{' | '}' => break,
                _ => {}
            }
        }
        tails = ends.into_iter().rev().map(|i| &rest[i..]).collect();
    }
    tails.into_iter().any(|tail| {
        let after = tail.trim_start_matches(|c: char| c.is_whitespace() || c == '*' || c == '&');
        if after.len() == tail.len() {
            return false;
        }
        let after = after.strip_prefix('~').unwrap_or(after);
        let name = leading_qualified_word(after);
        !name.is_empty()
            && (name == "operator"
                || name.ends_with("::operator")
                || after[name.len()..].trim_start().starts_with('('))
    })
}

// --- silent misreads ---

/// Whether the tree has a shape that cannot occur in real C++ although it
/// holds no `ERROR`: a function definition (directly in the file or in a
/// namespace) that has no function declarator (a macro read as a type and a
/// name, with a `namespace` / `class` after it read as its "declarator"), or
/// a body that directly holds a function, template, namespace, access
/// specifier or `public:` label — the macro broke a declaration and swallowed
/// what follows. A local class is valid C++ and is not counted.
fn reads_silently_wrong(root: Node, pre: &[u8]) -> bool {
    let mut found = false;
    visit_scopes(root, &mut |n| {
        if !found && is_fake_function(n, pre).is_some() {
            found = true;
        }
    });
    found
}

/// Calls `f` on every item of a declaration scope: the file's top level and
/// the bodies of namespaces, `extern "C"` blocks, preprocessor branches and
/// templates.
///
/// Iterative (the visiting order does not matter to the callers): scopes can
/// nest as deeply as the input says.
fn visit_scopes<'a>(node: Node<'a>, f: &mut dyn FnMut(Node<'a>)) {
    let mut scopes = vec![node];
    while let Some(scope) = scopes.pop() {
        let mut cursor = scope.walk();
        let children: Vec<Node<'a>> = scope.named_children(&mut cursor).collect();
        for child in children {
            match child.kind() {
                "namespace_definition" | "linkage_specification" => {
                    f(child);
                    if let Some(body) = child.child_by_field_name("body") {
                        if body.kind() == "declaration_list" {
                            scopes.push(body);
                        } else {
                            f(body);
                        }
                    }
                }
                "preproc_if"
                | "preproc_ifdef"
                | "preproc_else"
                | "preproc_elif"
                | "preproc_elifdef"
                | "template_declaration" => {
                    f(child);
                    scopes.push(child);
                }
                _ => f(child),
            }
        }
    }
}

/// The shape `tree-sitter-c` gives a function-shaped macro with a body, one
/// plain identifier as its argument and no return type (`TEST_IMPL(x) { … }`,
/// libuv; `DEFINE_RUN_ONCE_STATIC(x) { … }`, openssl): a `function_definition`
/// whose type is the macro's name (`type_identifier`) and whose declarator is
/// the parenthesized argument (`parenthesized_declarator`, holding exactly one
/// `identifier`). Returns `(name node, byte range of "(x)")`.
///
/// The name must pass [`is_macro_word`], the same condition as C++'s
/// `TEST(Suite, Name)`, and nothing may precede it (`static`, …). An
/// initializer misread as a block (`FOO (x) { .a = 1, };`: an ERROR directly in
/// the body, or a lone `;` after it) is not accepted. `tree-sitter-cpp` reads
/// some other things in the same shape (`FOO (*x) { … }`, a pointer
/// declarator inside the parentheses); they are not this shape and stay a
/// misread for [`is_fake_function`]. Other
/// arguments of the C grammar (`TEST_IMPL(unsigned int) { … }`) come out as a
/// `macro_type_specifier` instead, see [`classify_macro_type`].
fn c_macro_shape<'a>(def: Node<'a>, pre: &[u8]) -> Option<(Node<'a>, usize, usize)> {
    if def.kind() != "function_definition" {
        return None;
    }
    let ty = def.child_by_field_name("type")?;
    let d = def.child_by_field_name("declarator")?;
    if ty.kind() != "type_identifier" || d.kind() != "parenthesized_declarator" {
        return None;
    }
    let mut cursor = d.walk();
    let mut inner = d
        .named_children(&mut cursor)
        .filter(|c| c.kind() != "comment");
    let (Some(arg), None) = (inner.next(), inner.next()) else {
        return None;
    };
    if arg.kind() != "identifier" {
        return None;
    }
    // An initializer read as a body (`FOO (x) { .a = 1, };`): the body holds
    // an ERROR directly, or a lone `;` follows it (`};`). A body that merely
    // has an ERROR further down (`CHK(unsigned long, a);`, a macro call that
    // takes a type) is a body.
    let body = def.child_by_field_name("body")?;
    let mut bc = body.walk();
    let direct_error = body.children(&mut bc).any(|c| c.is_error());
    let semicolon_after = def
        .next_sibling()
        .is_some_and(|n| matches!(n.kind(), ";" | "empty_statement"));
    if direct_error || semicolon_after {
        return None;
    }
    let text = ty.utf8_text(pre).ok()?;
    // Nothing but the macro: no `static` / qualifiers in front of it.
    (is_macro_word(text.as_bytes()) && def.start_byte() == ty.start_byte()).then_some((
        ty,
        d.start_byte(),
        d.end_byte(),
    ))
}

fn is_fake_function(n: Node, pre: &[u8]) -> Option<&'static str> {
    if n.kind() != "function_definition" {
        return None;
    }
    let body = n.child_by_field_name("body")?;
    if c_macro_shape(n, pre).is_some() {
        // The C grammar's reading of `TEST_IMPL(x) { … }`: a macro unit, not
        // a misread (see [`c_macro_shape`]).
    } else if let Some(declarator) = n.child_by_field_name("declarator") {
        let d = strip_wrappers(declarator);
        let ok = match d.kind() {
            "function_declarator" | "operator_cast" => true,
            "qualified_identifier" => d.utf8_text(pre).is_ok_and(|t| t.contains("operator")),
            _ => false,
        };
        if !ok {
            return Some("no_function_declarator");
        }
    }
    let mut cursor = body.walk();
    body.named_children(&mut cursor)
        .find_map(|c| match c.kind() {
            "namespace_definition"
            | "function_definition"
            | "template_declaration"
            | "access_specifier"
            | "linkage_specification" => Some("declaration_in_body"),
            "labeled_statement" => c
                .child_by_field_name("label")
                .and_then(|l| l.utf8_text(pre).ok())
                .filter(|l| matches!(*l, "public" | "private" | "protected" | "signals" | "slots"))
                .map(|_| "access_label_in_body"),
            _ => None,
        })
}

// --- tree helpers ---

/// The source in its two forms: the original (hashes and character columns)
/// and the preprocessed copy the tree was parsed from (node text). Both have
/// the same length and line structure.
struct Cx<'a> {
    src: &'a [u8],
    pre: &'a [u8],
    /// The `.c`-only unit rules are on (docs/design.md §4, "C").
    c_rules: bool,
    /// The tree comes from `tree-sitter-c`: the stray-block checks apply
    /// (the C++ grammar keeps its established reading).
    c_grammar: bool,
    /// How deep the classification recursion is (namespaces, classes,
    /// templates, `#if` branches nested in one another).
    depth: std::cell::Cell<usize>,
}

/// The classification recurses once per nesting level of the *declarations*
/// (a class in a class, a namespace in a namespace, a nested `#if`), which is
/// a handful in real code. Anything deeper is not a file worth splitting (and
/// would eat the stack), so it is a [`ParseError`]. Walks over the tree that
/// can follow an arbitrarily deep *broken* tree are iterative instead.
const MAX_NESTING: usize = 100;

impl Cx<'_> {
    /// Runs `f` one nesting level deeper.
    fn nested<T>(&self, f: impl FnOnce() -> Res<T>) -> Res<T> {
        let depth = self.depth.get();
        if depth >= MAX_NESTING {
            return Err(ParseError);
        }
        self.depth.set(depth + 1);
        let r = f();
        self.depth.set(depth);
        r
    }

    fn text(&self, node: Node) -> Res<String> {
        node.utf8_text(self.pre)
            .map(str::to_string)
            .map_err(|_| ParseError)
    }

    fn span(&self, node: Node) -> Option<NameSpan> {
        maybe_span(node, self.src)
    }

    /// The span from `node`'s start to `end_byte` (trailing whitespace
    /// excluded), when it stays on one line.
    fn span_to(&self, node: Node, end_byte: usize) -> Option<NameSpan> {
        let start = node.start_byte();
        let text = std::str::from_utf8(self.src.get(start..end_byte)?)
            .ok()?
            .trim_end();
        if text.contains('\n') {
            return None;
        }
        let line_start = start - node.start_position().column;
        let before = std::str::from_utf8(self.src.get(line_start..start)?).ok()?;
        let start_char = before.chars().count();
        Some(NameSpan {
            line: node.start_position().row as u32 + 1,
            start_char,
            end_char: start_char + text.chars().count(),
        })
    }

    /// `node`'s tokens without comments and the `skip` byte ranges, joined
    /// without whitespace except a single space between two identifier-like
    /// tokens (`const std::string&`, `operator new`, `operator==`).
    fn compact(&self, node: Node, skip: &[(usize, usize)]) -> String {
        let mut out = String::new();
        self.compact_into(node, skip, &mut out);
        out
    }

    /// Iterative: a type or a name inside a broken tree can be very deep.
    fn compact_into(&self, node: Node, skip: &[(usize, usize)], out: &mut String) {
        let mut stack = vec![node];
        while let Some(node) = stack.pop() {
            if node.kind() == "comment"
                || skip
                    .iter()
                    .any(|&(a, b)| a <= node.start_byte() && node.end_byte() <= b)
            {
                continue;
            }
            if node.child_count() == 0 {
                if let Ok(t) = node.utf8_text(self.pre) {
                    let t = t.trim();
                    if let (Some(l), Some(f)) = (out.chars().last(), t.chars().next())
                        && is_ident_char(l)
                        && is_ident_char(f)
                    {
                        out.push(' ');
                    }
                    out.push_str(t);
                }
                continue;
            }
            // Children in source order: push them reversed.
            let mut cursor = node.walk();
            let children: Vec<Node> = node.children(&mut cursor).collect();
            stack.extend(children.into_iter().rev());
        }
    }

    /// The text of a qualified name's scope part: a `Box<T>` scope drops its
    /// arguments (`Box`) when they are just the template's own parameters, and
    /// keeps them as written (`Box<int>`, `Box<T*>`) for a specialization.
    fn scope_text(&self, scope: Node, tmpl: &[String]) -> String {
        if scope.kind() == "template_type"
            && let (Some(name), Some(args)) = (
                scope.child_by_field_name("name"),
                scope.child_by_field_name("arguments"),
            )
        {
            let mut cursor = args.walk();
            let given: Vec<String> = args
                .named_children(&mut cursor)
                .filter(|a| a.kind() != "comment")
                .map(|a| self.compact(a, &[]).trim_end_matches("...").to_string())
                .collect();
            if given == tmpl {
                return self.compact(name, &[]);
            }
        }
        self.compact(scope, &[])
    }
}

fn is_ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// A node plus the lines it occupies as a unit: the template header and the
/// trailing `;` (a sibling token) included.
#[derive(Clone, Copy)]
struct Item<'a> {
    node: Node<'a>,
    start: u32,
    end: u32,
}

impl<'a> Item<'a> {
    fn of(node: Node<'a>) -> Item<'a> {
        Item {
            node,
            start: start_line(node),
            end: end_line(node),
        }
    }

    /// The same lines, for the node a wrapper (`template<…>`,
    /// `extern "C"`, a `declaration`) holds.
    fn inner(self, node: Node<'a>) -> Item<'a> {
        Item { node, ..self }
    }
}

/// The named children of `parent` (except the `exclude`d ones) as items. A
/// `;` token following an item extends it (`class A {};`).
fn child_items<'a>(parent: Node<'a>, exclude: &[usize]) -> Vec<Item<'a>> {
    let mut items: Vec<Item<'a>> = Vec::new();
    let mut cursor = parent.walk();
    for child in parent.children(&mut cursor) {
        if child.is_named() {
            if !exclude.contains(&child.id()) {
                items.push(Item::of(child));
            }
        } else if child.kind() == ";"
            && let Some(last) = items.last_mut()
        {
            last.end = last.end.max(end_line(child));
        }
    }
    items
}

/// A `qualified_identifier` whose `::` is MISSING is a macro word or a type
/// followed by a name that the grammar glued together
/// (`QT_FASTCALL comp_func_solid_Clear`, `std::atomic<int> min_log_level`):
/// everything up to there is not a qualifier. Returns the name after the last
/// such break in the chain, or `n` itself when there is none.
fn effective_name(n: Node) -> Node {
    let mut result = n;
    let mut cur = n;
    while cur.kind() == "qualified_identifier" {
        let Some(name) = cur.child_by_field_name("name") else {
            break;
        };
        if has_missing_scope_operator(cur) {
            result = name;
        }
        cur = name;
    }
    result
}

/// The written scope of one `qualified_identifier` level. When the grammar
/// put a macro word in `scope` and the real scope in an `ERROR` node
/// (`STDMETHODCALLTYPE X::Get`), the `ERROR`'s text is the scope.
fn level_scope(n: Node, cx: &Cx, tmpl: &[String]) -> String {
    if let Some(err) = error_child(n)
        && is_single_identifier(err)
    {
        return cx.compact(err, &[]);
    }
    match n.child_by_field_name("scope") {
        Some(s) => cx.scope_text(s, tmpl),
        None => String::new(),
    }
}

fn error_child(n: Node) -> Option<Node> {
    let mut cursor = n.walk();
    n.children(&mut cursor).find(|c| c.is_error())
}

/// An `ERROR` that holds just one identifier (the `X` of
/// `STDMETHODCALLTYPE X::Get`).
fn is_single_identifier(err: Node) -> bool {
    err.child_count() == 1 && err.child(0).is_some_and(|c| c.kind() == "identifier")
}

/// Whether a `qualified_identifier` level is where the grammar glued something
/// unrelated to the name: a MISSING `::`, or an `ERROR` that is more than one
/// identifier (an `#ifdef` / `#else` in the middle of the declaration).
fn has_missing_scope_operator(n: Node) -> bool {
    if error_child(n).is_some_and(|e| !is_single_identifier(e)) {
        return true;
    }
    let mut cursor = n.walk();
    n.children(&mut cursor)
        .any(|c| c.is_missing() && c.kind() == "::")
}

/// The declarator a wrapper declarator (pointer, reference, parenthesized,
/// array, function, ...) holds. `reference_declarator` and
/// `parenthesized_declarator` have no `declarator` field, so the last named
/// child stands in.
fn inner_declarator(d: Node) -> Option<Node> {
    d.child_by_field_name("declarator").or_else(|| {
        let mut cursor = d.walk();
        d.named_children(&mut cursor)
            .filter(|c| !matches!(c.kind(), "comment" | "type_qualifier"))
            .last()
    })
}

/// Strips pointer / reference / attribute / initializer wrappers off a
/// declarator.
fn strip_wrappers(mut d: Node) -> Node {
    while matches!(
        d.kind(),
        "pointer_declarator" | "reference_declarator" | "attributed_declarator" | "init_declarator"
    ) {
        match inner_declarator(d) {
            Some(inner) => d = inner,
            None => break,
        }
    }
    d
}

/// The identifier-like node a declarator declares (through pointers,
/// arrays, parentheses and function declarators), if any.
fn name_leaf(mut d: Node) -> Option<Node> {
    loop {
        d = effective_name(d);
        match d.kind() {
            // A pointer to a member: `int Foo::* ptr` is a qualified `*ptr`.
            "qualified_identifier"
                if d.child_by_field_name("name")
                    .is_some_and(|n| n.kind().ends_with("declarator")) =>
            {
                d = d.child_by_field_name("name")?;
            }
            "identifier"
            | "field_identifier"
            | "type_identifier"
            | "qualified_identifier"
            | "destructor_name"
            | "operator_name"
            | "template_function"
            | "template_method"
            | "operator_cast"
            | "namespace_identifier" => return Some(d),
            k if k.ends_with("declarator") => d = inner_declarator(d)?,
            _ => return None,
        }
    }
}

/// The name node and the (abstract) function declarator holding the parameter
/// list of a callable's declarator: a function declarator, or a conversion
/// operator (`Foo::operator bool() const`, which has none of its own).
/// `None` for anything else (a variable, a function pointer).
fn callable_parts(declarator: Node) -> Option<(Node, Node)> {
    let d = strip_wrappers(declarator);
    match d.kind() {
        "function_declarator" => {
            let inner = d.child_by_field_name("declarator")?;
            (inner.kind() != "parenthesized_declarator").then_some((effective_name(inner), d))
        }
        "qualified_identifier" | "operator_cast" => {
            Some((effective_name(d), conversion_declarator(d)?))
        }
        _ => None,
    }
}

fn conversion_declarator(d: Node) -> Option<Node> {
    match d.kind() {
        "operator_cast" => {
            // `operator U*() const`: the function declarator sits below the
            // pointer declarator.
            let mut cur = d.child_by_field_name("declarator")?;
            while cur.kind() != "abstract_function_declarator" {
                cur = cur.child_by_field_name("declarator")?;
            }
            Some(cur)
        }
        "qualified_identifier" => {
            let mut cur = d;
            while cur.kind() == "qualified_identifier" {
                cur = cur.child_by_field_name("name")?;
            }
            conversion_declarator(cur)
        }
        _ => None,
    }
}

/// The names of a `template<…>` header's parameters (`T`, `N`, `Ts`).
fn template_params(list: Node, cx: &Cx) -> Vec<String> {
    let mut cursor = list.walk();
    list.named_children(&mut cursor)
        .filter(|p| p.kind() != "comment")
        .map(|p| {
            let leaf = match p.kind() {
                "optional_type_parameter_declaration" => p.child_by_field_name("name"),
                "parameter_declaration"
                | "optional_parameter_declaration"
                | "variadic_parameter_declaration" => {
                    p.child_by_field_name("declarator").and_then(name_leaf)
                }
                _ => {
                    let mut c = p.walk();
                    p.named_children(&mut c)
                        .filter(|x| x.kind() == "type_identifier")
                        .last()
                }
            };
            leaf.map(|l| cx.compact(l, &[])).unwrap_or_default()
        })
        .collect()
}

/// The declaration a `template<…>` header introduces, and the header's
/// parameter names.
fn unwrap_template<'a>(node: Node<'a>, cx: &Cx) -> (Option<Node<'a>>, Vec<String>) {
    let params = node
        .child_by_field_name("parameters")
        .map(|l| template_params(l, cx))
        .unwrap_or_default();
    let mut cursor = node.walk();
    let inner = node
        .named_children(&mut cursor)
        .filter(|c| {
            !matches!(
                c.kind(),
                "template_parameter_list" | "comment" | "requires_clause"
            )
        })
        .last();
    (inner, params)
}

fn is_type_spec(kind: &str) -> bool {
    matches!(
        kind,
        "class_specifier" | "struct_specifier" | "union_specifier" | "enum_specifier"
    )
}

/// The named type specifier with a body a `declaration` / `field_declaration`
/// defines (`struct S { … } s;`, a nested `enum class E { … };`).
fn defined_type<'a>(node: Node<'a>) -> Option<Node<'a>> {
    let ty = node.child_by_field_name("type")?;
    (is_type_spec(ty.kind())
        && ty.child_by_field_name("body").is_some()
        && ty
            .child_by_field_name("name")
            .is_some_and(|n| !n.is_missing()))
    .then_some(ty)
}

// --- classification ---

/// A unit under construction plus the scope its overloads are counted in.
struct CppUnit {
    raw: RawUnit,
    /// The namespace path (top level) or class name (members) the unit sits
    /// in; only units with the same key *and* scope are overloads.
    scope: String,
}

impl SameLineUnit for CppUnit {
    fn start_line(&self) -> u32 {
        self.raw.start_line
    }

    fn syntactic_end(&self) -> u32 {
        self.raw.syntactic_end
    }

    fn set_syntactic_end(&mut self, end: u32) {
        self.raw.syntactic_end = end;
    }
}

/// Where a list of sibling nodes sits.
enum Scope {
    /// The file's top level or a namespace body: `ns` is the written
    /// namespace path (only used to tell overloads apart).
    Top { ns: String },
    /// A class body: members are named `<name>::<member>`.
    Class { name: String },
}

impl Scope {
    /// The enclosing scope's name for overload counting.
    fn id(&self) -> String {
        match self {
            Scope::Top { ns } => ns.clone(),
            Scope::Class { name } => format!("class {name}"),
        }
    }

    /// The prefix for a nested type's own name (empty at the top level).
    fn prefix(&self) -> &str {
        match self {
            Scope::Top { .. } => "",
            Scope::Class { name } => name,
        }
    }
}

/// Whether a unit of this kind ends the header's reach: the first one in a
/// scope is the "breaker" ([`ScopeState::finish`]). Variables, type aliases,
/// `#define`s and macro call statements are not.
fn is_breaker(kind: DeclKind) -> bool {
    !matches!(
        kind,
        DeclKind::Var | DeclKind::Type | DeclKind::Define | DeclKind::Stmt
    )
}

/// What a scope has collected so far: the header-ish items (with the number of
/// units that came before each) and the flattened units.
#[derive(Default)]
struct ScopeState {
    /// `(units before it, end line)` of every header-ish item, in source
    /// order.
    header_items: Vec<(usize, u32)>,
    units: Vec<CppUnit>,
}

impl ScopeState {
    /// A header-ish item. Before the first unit it extends the header/head;
    /// later it rides along into the next unit, except that the header
    /// reaches over the simple units in front of it when a breaker follows
    /// ([`ScopeState::finish`]).
    fn header_ish(&mut self, end: u32) {
        self.header_items.push((self.units.len(), end));
    }

    /// Pushes the end of the last unit at or after index `from` down to
    /// `line` (a closing brace, `#else`, `#endif`).
    fn extend_last_from(&mut self, from: usize, line: u32) {
        if self.units.len() > from
            && let Some(last) = self.units.last_mut()
        {
            last.raw.syntactic_end = last.raw.syntactic_end.max(line);
        }
    }

    /// The header/head end candidate and the units.
    ///
    /// The header runs to the last header-ish item before the first breaker
    /// (the first unit that is not a variable, type alias, `#define` or
    /// macro call): the simple units in between are absorbed into it, so
    /// adding or removing an `#include`, a forward declaration or a `using
    /// namespace` there does not change the unit after it (docs/design.md §4,
    /// "C++"). Without a breaker there is nothing to protect, so only the
    /// header-ish items in front of the first unit count. The candidate is
    /// clamped to end before the first remaining unit's own line
    /// ([`clamp_header_end`]).
    fn finish(mut self) -> (Option<u32>, Vec<CppUnit>) {
        let limit = self
            .units
            .iter()
            .position(|u| is_breaker(u.raw.kind))
            .unwrap_or(0);
        let Some(&(absorbed, end)) = self.header_items.iter().rev().find(|(n, _)| *n <= limit)
        else {
            return (None, self.units);
        };
        // A unit that was extended over a closing `}` / `#endif` further down
        // takes that line into the header with it.
        let end = self
            .units
            .drain(..absorbed)
            .map(|u| u.raw.syntactic_end)
            .fold(end, u32::max);
        let header_end = match self.units.first() {
            Some(first) => clamp_header_end(end, first.raw.start_line),
            None => Some(end),
        };
        (header_end, self.units)
    }
}

fn unit(
    kind: DeclKind,
    name: String,
    key: String,
    name_span: Option<NameSpan>,
    it: Item,
    scope: String,
) -> CppUnit {
    CppUnit {
        raw: RawUnit {
            kind,
            name,
            key,
            name_span,
            start_line: it.start,
            syntactic_end: it.end,
            overload_suffix: None,
        },
        scope,
    }
}

fn classify_root(root: Node, cx: &Cx) -> Res<(Option<u32>, Vec<CppUnit>)> {
    let items = child_items(root, &[]);
    let top = Scope::Top { ns: String::new() };
    let mut state = ScopeState::default();
    match include_guard(&items, cx)? {
        Some((guard, define_end)) => {
            let exclude: Vec<usize> = guard
                .node
                .child_by_field_name("name")
                .map(|n| n.id())
                .into_iter()
                .collect();
            let body: Vec<Item> = child_items(guard.node, &exclude)
                .into_iter()
                .skip_while(|i| i.end <= define_end)
                .collect();
            state.header_ish(define_end);
            classify_nodes(&body, cx, &top, &mut state)?;
            if state.units.is_empty() {
                state.header_ish(guard.end);
            } else {
                state.extend_last_from(0, guard.end);
            }
        }
        None => classify_nodes(&items, cx, &top, &mut state)?,
    }
    Ok(state.finish())
}

/// The file-wide include guard, if there is one: the file's only
/// non-comment item is an `#ifndef X` with no `#else`, whose first item is
/// `#define X`. Returns the `#ifndef` item and the line the `#define` ends on.
fn include_guard<'a>(items: &[Item<'a>], cx: &Cx) -> Res<Option<(Item<'a>, u32)>> {
    let mut real = items.iter().filter(|i| i.node.kind() != "comment");
    let (Some(&guard), None) = (real.next(), real.next()) else {
        return Ok(None);
    };
    let node = guard.node;
    if node.kind() != "preproc_ifdef"
        || find_child_kind(node, "#ifndef").is_none()
        || node.child_by_field_name("alternative").is_some()
    {
        return Ok(None);
    }
    let Some(name) = node.child_by_field_name("name") else {
        return Ok(None);
    };
    let exclude = [name.id()];
    let body = child_items(node, &exclude);
    let Some(first) = body.iter().find(|i| i.node.kind() != "comment") else {
        return Ok(None);
    };
    if first.node.kind() != "preproc_def"
        || first
            .node
            .child_by_field_name("name")
            .map(|n| cx.text(n))
            .transpose()?
            != Some(cx.text(name)?)
    {
        return Ok(None);
    }
    Ok(Some((guard, first.end)))
}

fn classify_nodes(items: &[Item], cx: &Cx, scope: &Scope, state: &mut ScopeState) -> Res<()> {
    cx.nested(|| classify_items(items, cx, scope, state))
}

fn classify_items(items: &[Item], cx: &Cx, scope: &Scope, state: &mut ScopeState) -> Res<()> {
    let mut i = 0;
    while i < items.len() {
        let it = items[i];
        i += 1;
        let node = it.node;
        if node.is_error() || node.is_missing() || node.kind() == "comment" {
            continue;
        }
        match node.kind() {
            "preproc_if" | "preproc_ifdef" => {
                let items_before = state.header_items.len();
                let units_before = state.units.len();
                classify_preproc_branch(node, it.end, cx, scope, state)?;
                // A branch with something header-ish and no unit goes into
                // the header through its `#endif`.
                if state.units.len() == units_before && state.header_items.len() > items_before {
                    state.header_ish(it.end);
                }
            }
            _ => match scope {
                Scope::Top { ns } => {
                    i += classify_top_item(it, &items[i..], cx, ns, &[], state)?;
                }
                Scope::Class { name } => classify_member(it, cx, name, &[], state)?,
            },
        }
    }
    Ok(())
}

/// One branch of a `#if` / `#elif` / `#else` chain: its declarations are
/// classified in place; the last unit of the branch is extended down over
/// the line of the directive that ends it (`#elif` / `#else` at the start of
/// the alternative, or `#endif` at `endif_line`).
fn classify_preproc_branch(
    node: Node,
    endif_line: u32,
    cx: &Cx,
    scope: &Scope,
    state: &mut ScopeState,
) -> Res<()> {
    // A loop over the `#elif` / `#else` chain, not a recursion: the chain
    // can be as long as the input says.
    let mut node = node;
    loop {
        let alternative = node.child_by_field_name("alternative");
        let exclude: Vec<usize> = ["condition", "name", "alternative"]
            .iter()
            .filter_map(|f| node.child_by_field_name(f))
            .map(|n| n.id())
            .collect();
        let body = child_items(node, &exclude);
        let before = state.units.len();
        classify_nodes(&body, cx, scope, state)?;
        match alternative {
            Some(alt) => {
                state.extend_last_from(before, start_line(alt));
                node = alt;
            }
            None => {
                state.extend_last_from(before, endif_line);
                return Ok(());
            }
        }
    }
}

/// A namespace or `extern "C" { … }`: not a unit. Its children are
/// classified as if they sat at this level. Returns nothing; the opening
/// `{` line is a header candidate while no unit exists, and the closing `}`
/// belongs to the last unit inside (or to the header when none is).
fn classify_container(
    it: Item,
    body: Node,
    cx: &Cx,
    ns: String,
    state: &mut ScopeState,
) -> Res<()> {
    let open_line = find_child_kind(body, "{")
        .map(end_line)
        .unwrap_or(start_line(body));
    // After the first unit a `namespace Y {` line rides into the next unit
    // like any other late item; it is not a mark for the header to reach.
    let first = state.units.is_empty();
    if first {
        state.header_ish(open_line);
    }
    let before = state.units.len();
    let children = child_items(body, &[]);
    classify_nodes(&children, cx, &Scope::Top { ns }, state)?;
    if state.units.len() > before {
        state.extend_last_from(before, it.end);
    } else if first {
        state.header_ish(it.end);
    }
    Ok(())
}

/// Classifies one item at the top level or in a namespace. Returns how many
/// of the following `rest` items it consumed (doctest's block).
fn classify_top_item(
    it: Item,
    rest: &[Item],
    cx: &Cx,
    ns: &str,
    tmpl: &[String],
    state: &mut ScopeState,
) -> Res<usize> {
    let node = it.node;
    let scope = Scope::Top { ns: ns.to_string() };
    // The grammar has no module declarations: `module;`, `export module m;`
    // and `import x;` read as expression statements or declarations.
    if matches!(node.kind(), "declaration" | "expression_statement")
        && node.utf8_text(cx.pre).is_ok_and(is_module_directive)
    {
        state.header_ish(it.end);
        return Ok(0);
    }
    match node.kind() {
        "preproc_include" | "preproc_call" | "using_declaration" | "namespace_alias_definition" => {
            state.header_ish(it.end);
        }
        "preproc_def" | "preproc_function_def" => {
            if state.units.is_empty() {
                state.header_ish(it.end);
            } else if let Some(name) = node.child_by_field_name("name") {
                let n = cx.text(name)?;
                state.units.push(unit(
                    DeclKind::Define,
                    n.clone(),
                    format!("define:{n}"),
                    cx.span(name),
                    it,
                    scope.id(),
                ));
                // Before the first breaker a `#define` is a header item too
                // (it is absorbed with the units in front of it when a
                // breaker follows, and stays a unit when none does).
                if !state.units.iter().any(|u| is_breaker(u.raw.kind)) {
                    state.header_ish(it.end);
                }
            }
        }
        "namespace_definition" => {
            let Some(body) = node.child_by_field_name("body") else {
                return Ok(0);
            };
            let inner = match node.child_by_field_name("name") {
                Some(name) => {
                    let n = cx.compact(name, &[]);
                    if ns.is_empty() {
                        n
                    } else {
                        format!("{ns}::{n}")
                    }
                }
                None => ns.to_string(),
            };
            classify_container(it, body, cx, inner, state)?;
        }
        "linkage_specification" => {
            let Some(body) = node.child_by_field_name("body") else {
                return Ok(0);
            };
            if body.kind() == "declaration_list" {
                classify_container(it, body, cx, ns.to_string(), state)?;
            } else {
                return cx.nested(|| classify_top_item(it.inner(body), rest, cx, ns, tmpl, state));
            }
        }
        "template_declaration" => {
            let (inner, params) = unwrap_template(node, cx);
            let Some(inner) = inner else {
                return Ok(0);
            };
            let params = if tmpl.is_empty() {
                params
            } else {
                tmpl.to_vec()
            };
            return cx.nested(|| classify_top_item(it.inner(inner), rest, cx, ns, &params, state));
        }
        "class_specifier" | "struct_specifier" | "union_specifier" | "enum_specifier" => {
            if node.child_by_field_name("body").is_some() {
                if !type_units(it, node, cx, &scope, tmpl, state)? {
                    state.header_ish(it.end);
                }
            } else {
                // A forward declaration.
                state.header_ish(it.end);
            }
        }
        "function_definition" => {
            if let Some(u) = function_unit(it, node, cx, &scope, tmpl)? {
                state.units.push(u);
            }
        }
        "declaration" => {
            if let Some(ty) = defined_type(node) {
                if !type_units(it.inner(ty), ty, cx, &scope, tmpl, state)? {
                    state.header_ish(it.end);
                }
            } else if let Some(declarator) = node.child_by_field_name("declarator") {
                if callable_parts(declarator).is_some() {
                    if cx.c_rules {
                        // `.c`: a prototype (also `extern`) is a forward
                        // declaration of a later definition, like `class
                        // Foo;` — header-ish.
                        state.header_ish(it.end);
                    } else if let Some(u) = function_unit(it, node, cx, &scope, tmpl)? {
                        state.units.push(u);
                    }
                } else if let Some(leaf) = name_leaf(declarator) {
                    let name = cx.compact(leaf, &[]);
                    state.units.push(unit(
                        DeclKind::Var,
                        name.clone(),
                        format!("var:{name}"),
                        cx.span(leaf),
                        it,
                        scope.id(),
                    ));
                }
            } else {
                // `class Foo;`-like declarations without a declarator.
                state.header_ish(it.end);
            }
        }
        "type_definition" | "alias_declaration" | "concept_definition" => {
            let leaf = match node.kind() {
                "type_definition" => node.child_by_field_name("declarator").and_then(name_leaf),
                _ => node.child_by_field_name("name"),
            };
            if let Some(leaf) = leaf {
                let name = cx.compact(leaf, &[]);
                state.units.push(unit(
                    DeclKind::Type,
                    name.clone(),
                    format!("type:{name}"),
                    cx.span(leaf),
                    it,
                    scope.id(),
                ));
            }
        }
        "static_assert_declaration" => {
            state.units.push(unit(
                DeclKind::Stmt,
                "static_assert".to_string(),
                "stmt:static_assert".to_string(),
                None,
                it,
                scope.id(),
            ));
        }
        "expression_statement" => return classify_call_statement(it, rest, cx, &scope, state),
        // `tree-sitter-c`: `TEST_IMPL(struct foo) { … }` is a macro type with
        // a missing `;`, then a top-level block (like doctest's call).
        "macro_type_specifier" => return classify_macro_type(it, rest, cx, &scope, state),
        // A block no unit took (`foo(int x) { … }`): it would ride into the
        // previous unit unseen.
        "compound_statement" if cx.c_grammar => return Err(ParseError),
        _ => {}
    }
    Ok(0)
}

/// A top-level `macro_type_specifier` directly followed by a block: one
/// `macro` unit through the end of the block (what `tree-sitter-c` makes of
/// `NAME(type) { … }` when the argument is not a plain identifier). Returns
/// how many following items it swallowed; without a block it is not a unit.
fn classify_macro_type(
    it: Item,
    rest: &[Item],
    cx: &Cx,
    scope: &Scope,
    state: &mut ScopeState,
) -> Res<usize> {
    let node = it.node;
    let Some(name) = node.child_by_field_name("name") else {
        return Ok(0);
    };
    let Some((skipped, block)) = rest
        .iter()
        .enumerate()
        .find(|(_, i)| i.node.kind() != "comment")
        .filter(|(_, i)| i.node.kind() == "compound_statement")
    else {
        return Ok(0);
    };
    let own = cx.text(name)?;
    if !is_macro_word(own.as_bytes()) {
        // A block after something that is not a macro call (`foo(struct s)
        // { … }`): it would be silently swallowed by the previous unit.
        return Err(ParseError);
    }
    let params_text = String::from_utf8_lossy(&cx.pre[name.end_byte()..node.end_byte()]);
    state.units.push(CppUnit {
        raw: RawUnit {
            kind: DeclKind::Macro,
            name: format!("{own}{}", collapse_ws(&params_text)),
            key: format!("macro:{own}{}", strip_whitespace(&params_text)),
            name_span: cx.span(name),
            start_line: it.start,
            syntactic_end: block.end,
            overload_suffix: None,
        },
        scope: scope.id(),
    });
    Ok(skipped + 1)
}

/// Whether `text` is a C++20 module directive (`module;`, `module m;`,
/// `export module m;`, `import <x>;`, `export import m;`), which the grammar
/// cannot read.
fn is_module_directive(text: &str) -> bool {
    let mut rest = text.trim_start();
    let mut word = leading_word(rest);
    if word == "export" {
        rest = rest[word.len()..].trim_start();
        word = leading_word(rest);
    }
    matches!(word, "module" | "import")
        && rest[word.len()..]
            .starts_with(|c: char| c.is_whitespace() || matches!(c, ';' | '<' | '"' | ':'))
}

/// A top-level macro call: a `stmt` (`stmt:FOO:x`), or, when the call has no
/// `;` and a block follows (doctest's `TEST_CASE("x") { … }`), one `macro`
/// unit through the end of the block. Returns how many following items it
/// swallowed.
fn classify_call_statement(
    it: Item,
    rest: &[Item],
    cx: &Cx,
    scope: &Scope,
    state: &mut ScopeState,
) -> Res<usize> {
    let node = it.node;
    let mut cursor = node.walk();
    let Some(call) = node
        .named_children(&mut cursor)
        .find(|c| c.kind() == "call_expression")
    else {
        return Ok(0);
    };
    let (Some(callee), Some(args)) = (
        call.child_by_field_name("function"),
        call.child_by_field_name("arguments"),
    ) else {
        return Ok(0);
    };
    let callee_text = cx.compact(callee, &[]);
    let span = cx.span(callee);

    let has_string_arg = {
        let mut c = args.walk();
        args.named_children(&mut c)
            .any(|a| a.kind() == "string_literal")
    };
    let missing_semicolon = node
        .child(node.child_count().saturating_sub(1))
        .is_some_and(|c| c.is_missing());
    if missing_semicolon
        && let Some((skipped, block)) = rest
            .iter()
            .enumerate()
            .find(|(_, i)| i.node.kind() != "comment")
            .filter(|(_, i)| i.node.kind() == "compound_statement")
    {
        // A block after a call that is neither a macro (`FOO(a)`) nor
        // doctest-like (`name("x")`) is a stray function body (`main() { … }`,
        // a K&R `foo(a, b) { … }`): not a unit, and not to be swallowed.
        if cx.c_grammar && !is_macro_word(callee_text.as_bytes()) && !has_string_arg {
            return Err(ParseError);
        }
        let args_text = collapse_ws(&cx.text(args)?);
        let key_args = strip_whitespace(&cx.text(args)?);
        state.units.push(CppUnit {
            raw: RawUnit {
                kind: DeclKind::Macro,
                name: format!("{callee_text}{args_text}"),
                key: format!("macro:{callee_text}{key_args}"),
                name_span: span,
                start_line: it.start,
                syntactic_end: block.end,
                overload_suffix: None,
            },
            scope: scope.id(),
        });
        return Ok(skipped + 1);
    }

    let mut key = format!("stmt:{callee_text}");
    let mut c = args.walk();
    if let Some(first) = args.named_children(&mut c).find(|a| a.kind() != "comment") {
        match first.kind() {
            "string_literal" => {
                let mut cc = first.walk();
                let content = first
                    .named_children(&mut cc)
                    .find(|x| x.kind() == "string_content")
                    .map(|x| cx.text(x))
                    .transpose()?
                    .unwrap_or_default();
                if !content.is_empty() {
                    key.push(':');
                    key.push_str(&collapse_ws(&content));
                }
            }
            "identifier" | "qualified_identifier" | "field_identifier" | "number_literal" => {
                key.push(':');
                key.push_str(&cx.compact(first, &[]));
            }
            _ => {}
        }
    }
    state
        .units
        .push(unit(DeclKind::Stmt, callee_text, key, span, it, scope.id()));
    Ok(0)
}

/// Classifies one member of a class body.
fn classify_member(
    it: Item,
    cx: &Cx,
    class_name: &str,
    tmpl: &[String],
    state: &mut ScopeState,
) -> Res<()> {
    let node = it.node;
    let scope = Scope::Class {
        name: class_name.to_string(),
    };
    match node.kind() {
        // Before the first member unit an access specifier is part of the
        // head; after it, like a comment, it rides into the next unit.
        "access_specifier" => {
            if state.units.is_empty() {
                state.header_ish(it.end);
            }
        }
        // Like comments, these ride into the next unit.
        "preproc_include" | "preproc_call" | "preproc_def" | "preproc_function_def" => {}
        "template_declaration" => {
            let (inner, params) = unwrap_template(node, cx);
            let Some(inner) = inner else {
                return Ok(());
            };
            let params = if tmpl.is_empty() {
                params
            } else {
                tmpl.to_vec()
            };
            return cx.nested(|| classify_member(it.inner(inner), cx, class_name, &params, state));
        }
        "function_definition" => {
            if node.child_by_field_name("body").is_some()
                && let Some(u) = function_unit(it, node, cx, &scope, tmpl)?
            {
                state.units.push(u);
            } else {
                state.header_ish(it.end);
            }
        }
        "class_specifier" | "struct_specifier" | "union_specifier" | "enum_specifier" => {
            if !(node.child_by_field_name("body").is_some()
                && node.child_by_field_name("name").is_some()
                && type_units(it, node, cx, &scope, tmpl, state)?)
            {
                state.header_ish(it.end);
            }
        }
        "field_declaration" | "declaration" => {
            if let Some(ty) = defined_type(node) {
                if !type_units(it.inner(ty), ty, cx, &scope, tmpl, state)? {
                    state.header_ish(it.end);
                }
            } else {
                state.header_ish(it.end);
            }
        }
        _ => state.header_ish(it.end),
    }
    Ok(())
}

/// A function-like unit: a function definition or prototype at namespace
/// scope, or a member function with a body. `None` when the declarator is
/// not a function's (the caller treats the item as no unit).
fn function_unit(
    it: Item,
    def: Node,
    cx: &Cx,
    scope: &Scope,
    tmpl: &[String],
) -> Res<Option<CppUnit>> {
    if matches!(scope, Scope::Top { .. })
        && let Some((name_node, params_start, params_end)) = c_macro_shape(def, cx.pre)
    {
        let own = cx.text(name_node)?;
        let params_text = String::from_utf8_lossy(&cx.pre[params_start..params_end]).into_owned();
        return Ok(Some(CppUnit {
            raw: RawUnit {
                kind: DeclKind::Macro,
                name: format!("{own}{}", collapse_ws(&params_text)),
                key: format!("macro:{own}{}", strip_whitespace(&params_text)),
                name_span: cx.span(name_node),
                start_line: it.start,
                syntactic_end: it.end,
                overload_suffix: None,
            },
            scope: scope.id(),
        }));
    }
    let Some(declarator) = def.child_by_field_name("declarator") else {
        return Ok(None);
    };
    let Some((name_node, fd)) = callable_parts(declarator) else {
        return Ok(None);
    };
    let (own, last) = callable_name(name_node, cx, tmpl)?;
    let qualified = name_node.kind() == "qualified_identifier";

    // A function-shaped macro with a body: `TEST(Suite, Name) { … }`.
    if matches!(scope, Scope::Top { .. })
        && def.kind() == "function_definition"
        && def.child_by_field_name("type").is_none()
        && name_node.kind() == "identifier"
        && is_macro_word(own.as_bytes())
        && let Some(params) = fd.child_by_field_name("parameters")
    {
        let params_text = cx.text(params)?;
        return Ok(Some(CppUnit {
            raw: RawUnit {
                kind: DeclKind::Macro,
                name: format!("{own}{}", collapse_ws(&params_text)),
                key: format!("macro:{own}{}", strip_whitespace(&params_text)),
                name_span: cx.span(name_node),
                start_line: it.start,
                syntactic_end: it.end,
                overload_suffix: None,
            },
            scope: scope.id(),
        }));
    }

    let (kind, name, key) = match scope {
        Scope::Class { name: class } => (
            DeclKind::Method,
            format!("{class}::{own}"),
            format!("method:{class}::{own}"),
        ),
        Scope::Top { .. } if qualified => (DeclKind::Method, own.clone(), format!("method:{own}")),
        Scope::Top { .. } => (DeclKind::Func, own.clone(), format!("func:{own}")),
    };
    // Overloads are counted per class: an out-of-class definition is in the
    // scope of the class it names, so it meets the in-class definitions.
    let scope_id = if qualified && matches!(scope, Scope::Top { .. }) {
        format!("class {}", qualifier_of(name_node, cx, tmpl))
    } else {
        scope.id()
    };
    let span = if last.kind() == "operator_cast" {
        // `operator bool`, not the `() const` after it.
        let end = conversion_declarator(last).map_or(last.end_byte(), |d| d.start_byte());
        cx.span_to(last, end)
    } else {
        cx.span(last)
    };
    let mut u = unit(kind, name, key, span, it, scope_id);
    // C has no overloads: a repeated name (`#if` branches) is numbered by
    // `build_decls`, never given parameter types.
    if !cx.c_rules {
        u.raw.overload_suffix = Some(signature(fd, cx));
    }
    Ok(Some(u))
}

/// The written qualifier of a qualified name, without the name itself
/// (`ns::Foo` of `ns::Foo::bar`), with the same template-argument rule as
/// [`callable_name`].
fn qualifier_of(n: Node, cx: &Cx, tmpl: &[String]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut cur = effective_name(n);
    loop {
        parts.push(level_scope(cur, cx, tmpl));
        match cur.child_by_field_name("name") {
            Some(name) if name.kind() == "qualified_identifier" => cur = effective_name(name),
            _ => break,
        }
    }
    parts.join("::")
}

/// A callable's name as written (`f`, `Foo::bar`, `ns::Foo::~Foo`,
/// `Foo::operator==`, `max_of<int>`), and the node to point `name_span` at.
/// Template arguments of a qualifying scope are dropped unless they make it a
/// specialization ([`Cx::scope_text`]).
fn callable_name<'a>(n: Node<'a>, cx: &Cx, tmpl: &[String]) -> Res<(String, Node<'a>)> {
    // A chain of qualifiers (`a::b::c::f`): walk it, collecting the scopes.
    let mut scopes: Vec<String> = Vec::new();
    let mut n = effective_name(n);
    while n.kind() == "qualified_identifier" {
        let name = n.child_by_field_name("name").ok_or(ParseError)?;
        scopes.push(level_scope(n, cx, tmpl));
        n = effective_name(name);
    }
    let (mut text, last) = callable_leaf(n, cx)?;
    for scope in scopes.into_iter().rev() {
        text = format!("{scope}::{text}");
    }
    Ok((text, last))
}

/// The name without any qualifier: an operator, a template function, or a
/// plain identifier.
fn callable_leaf<'a>(n: Node<'a>, cx: &Cx) -> Res<(String, Node<'a>)> {
    match n.kind() {
        "operator_cast" => {
            // `operator bool`: the type, without the `()` and qualifiers.
            let skip: Vec<(usize, usize)> = conversion_declarator(n)
                .map(|d| (d.start_byte(), n.end_byte()))
                .into_iter()
                .collect();
            Ok((cx.compact(n, &skip), n))
        }
        _ => Ok((cx.compact(n, &[]), n)),
    }
}

/// A function's parameter types in `(A,B)` form (`()` with none) followed by
/// its `const` / `volatile` / `&` / `&&` qualifiers. Each type is its source
/// text without the parameter's name, default value, attributes and
/// comments, whitespace removed except between two words.
fn signature(fd: Node, cx: &Cx) -> String {
    let mut params: Vec<String> = Vec::new();
    if let Some(list) = fd.child_by_field_name("parameters") {
        let mut cursor = list.walk();
        for p in list.children(&mut cursor) {
            match p.kind() {
                "parameter_declaration"
                | "optional_parameter_declaration"
                | "variadic_parameter_declaration" => params.push(parameter_type(p, cx)),
                "..." => params.push("...".to_string()),
                _ => {}
            }
        }
    }
    if params.len() == 1 && params[0] == "void" {
        params.clear();
    }
    let mut out = format!("({})", params.join(","));
    let mut cursor = fd.walk();
    for q in fd.children(&mut cursor) {
        if matches!(q.kind(), "type_qualifier" | "ref_qualifier") {
            out.push(' ');
            out.push_str(&cx.compact(q, &[]));
        }
    }
    out
}

fn parameter_type(p: Node, cx: &Cx) -> String {
    let mut skip: Vec<(usize, usize)> = Vec::new();
    if let Some(leaf) = p.child_by_field_name("declarator").and_then(name_leaf) {
        skip.push((leaf.start_byte(), leaf.end_byte()));
    }
    if let Some(v) = p.child_by_field_name("default_value") {
        skip.push((v.start_byte(), v.end_byte()));
    }
    let mut cursor = p.walk();
    for c in p.children(&mut cursor) {
        if matches!(
            c.kind(),
            "=" | "attribute_declaration" | "attribute_specifier"
        ) {
            skip.push((c.start_byte(), c.end_byte()));
        }
    }
    cx.compact(p, &skip)
}

/// Splits a `class` / `struct` / `union` into its head plus member units, or
/// makes an `enum` one unit — see this module's doc. `it` is the item the
/// type belongs to (its template header and trailing `;` included). Returns
/// `false` when the type cannot be a unit (an anonymous class); the caller
/// then treats the item as header-ish.
fn type_units(
    it: Item,
    spec: Node,
    cx: &Cx,
    scope: &Scope,
    tmpl: &[String],
    state: &mut ScopeState,
) -> Res<bool> {
    // An absent (MISSING) name is no name: `enum : int { A };`.
    let name_node = spec.child_by_field_name("name").filter(|n| !n.is_missing());
    let prefix = scope.prefix();
    if spec.kind() == "enum_specifier" {
        // An anonymous enum is named after its first enumerator.
        let (own, span) = match name_node {
            Some(n) => (cx.compact(n, &[]), cx.span(n)),
            None => {
                if matches!(scope, Scope::Class { .. }) {
                    return Ok(false);
                }
                let first = spec
                    .child_by_field_name("body")
                    .and_then(|b| {
                        let mut c = b.walk();
                        b.named_children(&mut c).find(|e| e.kind() == "enumerator")
                    })
                    .and_then(|e| e.child_by_field_name("name"));
                match first {
                    Some(f) => (cx.compact(f, &[]), cx.span(f)),
                    None => return Ok(false),
                }
            }
        };
        let full = if prefix.is_empty() {
            own
        } else {
            format!("{prefix}::{own}")
        };
        state.units.push(unit(
            DeclKind::Enum,
            full.clone(),
            format!("enum:{full}"),
            span,
            it,
            scope.id(),
        ));
        return Ok(true);
    }

    let Some(name_node) = name_node else {
        return Ok(false);
    };
    // A class defined outside its enclosing class (`struct Outer<T>::Node {`)
    // is named like an out-of-class member function.
    let own = match name_node.kind() {
        "qualified_identifier" => callable_name(name_node, cx, tmpl)?.0,
        _ => cx.compact(name_node, &[]),
    };
    let full = if prefix.is_empty() {
        own
    } else {
        format!("{prefix}::{own}")
    };
    let (kind, key_prefix) = match spec.kind() {
        "struct_specifier" => (DeclKind::Struct, "struct"),
        "union_specifier" => (DeclKind::Union, "union"),
        _ => (DeclKind::Class, "class"),
    };
    let mut head = unit(
        kind,
        full.clone(),
        format!("{key_prefix}:{full}"),
        cx.span(name_node),
        it,
        scope.id(),
    );
    let Some(body) = spec.child_by_field_name("body") else {
        state.units.push(head);
        return Ok(true);
    };
    let opening_brace_line = find_child_kind(body, "{")
        .map(end_line)
        .unwrap_or(start_line(body));
    let members = child_items(body, &[]);
    let inner = Scope::Class { name: full };
    let mut inner_state = ScopeState::default();
    classify_nodes(&members, cx, &inner, &mut inner_state)?;
    let (head_end_candidate, mut inner_units) = inner_state.finish();
    let Some(last) = inner_units.last_mut() else {
        state.units.push(head);
        return Ok(true);
    };
    last.raw.syntactic_end = it.end;
    // Never before the `{` line: a head-ish member sharing its line with the
    // first member unit gets clamped to the line above it, which for a
    // one-line type is above the type itself. The same-line join then folds
    // that member unit into the head instead.
    head.raw.syntactic_end =
        head_end_candidate.map_or(opening_brace_line, |e| e.max(opening_brace_line));
    state.units.push(head);
    state.units.append(&mut inner_units);
    Ok(true)
}

// --- overloads ---

/// Appends each function-like unit's parameter types to its key when more
/// than one unit of the same scope shares that key (docs/design.md §4,
/// "C++", overloads). Runs after the same-line join so a unit that folded
/// into its neighbor does not count.
fn apply_overload_types(units: &mut [CppUnit]) {
    let mut counts: HashMap<(String, String), usize> = HashMap::new();
    for u in units.iter().filter(|u| u.raw.overload_suffix.is_some()) {
        *counts
            .entry((u.scope.clone(), u.raw.key.clone()))
            .or_insert(0) += 1;
    }
    for u in units.iter_mut() {
        if let Some(sig) = &u.raw.overload_suffix
            && counts
                .get(&(u.scope.clone(), u.raw.key.clone()))
                .is_some_and(|&n| n > 1)
        {
            u.raw.key.push_str(sig);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match CppLanguage.decls(src.as_bytes()) {
            Ok(d) => d,
            Err(e) => panic!("expected successful parse, got {e:?}\nsrc:\n{src}"),
        }
    }

    fn find<'a>(decls: &'a [Decl], key: &str) -> &'a Decl {
        decls
            .iter()
            .find(|d| d.key == key)
            .unwrap_or_else(|| panic!("no decl with key {key:?} in {decls:#?}"))
    }

    fn keys(decls: &[Decl]) -> Vec<&str> {
        decls.iter().map(|d| d.key.as_str()).collect()
    }

    fn line_count(src: &str) -> u32 {
        partition::line_starts(src.as_bytes()).len() as u32
    }

    /// `(start_line, end_line)` of the unit with `key`.
    fn range(decls: &[Decl], key: &str) -> (u32, u32) {
        let d = find(decls, key);
        (d.start_line, d.end_line)
    }

    /// Property: the decls are sorted, contiguous, gap-free, start at line
    /// 1, and end at the file's line count.
    fn assert_partitions(decls: &[Decl], line_count: u32) {
        assert!(!decls.is_empty(), "must have at least one unit");
        assert_eq!(decls[0].start_line, 1, "first unit must start at line 1");
        for d in decls {
            assert!(d.start_line <= d.end_line, "{:?} is inverted", d.key);
        }
        for pair in decls.windows(2) {
            let [a, b] = pair else { unreachable!() };
            assert_eq!(
                b.start_line,
                a.end_line + 1,
                "gap or overlap between {:?} and {:?}",
                a.key,
                b.key
            );
        }
        assert_eq!(decls.last().unwrap().end_line, line_count);
    }

    fn check(src: &str) -> Vec<Decl> {
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        d
    }

    fn is_parse_error(src: &str) -> bool {
        CppLanguage.decls(src.as_bytes()).is_err()
    }

    fn pre(src: &str) -> String {
        String::from_utf8(preprocess(src.as_bytes())).unwrap()
    }

    // --- header ---

    #[test]
    fn empty_file_is_a_single_header() {
        let d = check("");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].key, "header");
        assert_eq!(d[0].name, "");
        assert_eq!(d[0].name_span, None);
    }

    #[test]
    fn includes_only_is_a_single_header() {
        let src = "// Copyright\n#pragma once\n#include <string>\n#include \"a.h\"\nusing namespace std;\nusing std::string;\nclass Foo;\n";
        let d = check(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].end_line, 7);
    }

    #[test]
    fn comment_only_file_is_a_single_header() {
        let d = check("// nothing here\n/* at all */\n");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
    }

    #[test]
    fn header_runs_through_forward_declarations_and_leading_defines() {
        let src = "#include <a>\n#define X 1\ntemplate <class T> class Fwd;\nenum class E : int;\nstruct S;\n\n/// Doc\nvoid f();\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 6));
        assert_eq!(range(&d, "func:f"), (7, 8), "the doc comment rides with f");
    }

    #[test]
    fn no_header_items_means_no_header_decl() {
        let d = check("void f() {}\n");
        assert_eq!(keys(&d), ["func:f"]);
    }

    #[test]
    fn leading_comment_goes_to_the_first_unit() {
        let d = check("// comment\nvoid f() {}\n");
        assert_eq!(keys(&d), ["func:f"]);
        assert_eq!(range(&d, "func:f"), (1, 2));
    }

    #[test]
    fn include_sharing_a_line_with_the_first_unit_is_clamped() {
        let d = check("#include <a>\nusing namespace b; void f() {}\n");
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "func:f"), (2, 2));
    }

    #[test]
    fn nested_namespace_openers_before_the_first_unit_go_to_the_header() {
        let src = "#include <a>\nnamespace a {\nnamespace b {\nusing namespace c;\n\nvoid f() {}\n\n}  // namespace b\n}  // namespace a\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 5));
        assert_eq!(
            range(&d, "func:f"),
            (6, 9),
            "the closing braces belong to the last unit"
        );
    }

    #[test]
    fn namespace_without_units_is_all_header() {
        let src = "namespace a {\nusing namespace b;\n}\n";
        let d = check(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
    }

    // --- header and late header-ish items ---

    #[test]
    fn late_include_after_a_breaker_rides_into_the_next_unit() {
        let src = "#include <a>\n\nvoid f() {}\n\n#include <b>\nvoid g() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "func:g"]);
        assert_eq!(range(&d, "func:g"), (5, 6));
    }

    #[test]
    fn simple_units_before_late_header_items_are_absorbed_into_the_header() {
        let src = "#include <a>\nusing json = nlohmann::json;\nstatic const int kX = 1;\n#include <b>\nusing namespace nlohmann;\n\nint main() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:main"]);
        assert_eq!(range(&d, "header"), (1, 6));
        assert_eq!(range(&d, "func:main"), (7, 7));
    }

    #[test]
    fn adding_an_include_before_the_first_breaker_leaves_the_next_unit_untouched() {
        let before = "#include <a>\nstatic const int kX = 1;\nclass Foo;\nvoid f() {}\n";
        let after =
            "#include <a>\nstatic const int kX = 1;\n#include <b>\nclass Foo;\nvoid f() {}\n";
        let b = check(before);
        let a = check(after);
        assert_eq!(find(&b, "func:f").hash, find(&a, "func:f").hash);
        assert_ne!(find(&b, "header").hash, find(&a, "header").hash);
    }

    #[test]
    fn without_a_breaker_nothing_is_absorbed() {
        let src =
            "#include <a>\nstatic const int kX = 1;\n#include <b>\nstatic const int kY = 2;\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "var:kX", "var:kY"]);
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "var:kY"), (3, 4), "a late include rides along");
    }

    #[test]
    fn defines_before_the_first_unit_are_header_and_later_ones_are_units() {
        let src = "#define A 1\n#define B(x) \\\n  ((x) + 1)\nvoid f() {}\n#define C 2\n#define D(y) y\nvoid g() {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["header", "func:f", "define:C", "define:D", "func:g"]
        );
        assert_eq!(range(&d, "header"), (1, 3));
        assert_eq!(find(&d, "define:C").kind, DeclKind::Define);
        assert_eq!(find(&d, "define:C").name, "C");
    }

    // --- functions, methods, overloads ---

    #[test]
    fn functions_and_prototypes_are_units() {
        let src = "int add(int a, int b) { return a + b; }\nvoid proto(const char* s);\nstatic inline int* ptr() { return nullptr; }\n[[nodiscard]] constexpr auto id(int x) -> int { return x; }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:add", "func:proto", "func:ptr", "func:id"]);
        assert!(d.iter().all(|u| u.kind == DeclKind::Func));
    }

    #[test]
    fn out_of_class_definitions_keep_their_written_qualified_name() {
        let src = "namespace n {\nvoid Foo::bar() {}\nFoo::Foo() {}\nFoo::~Foo() {}\nbool Foo::operator==(const Foo& o) const { return true; }\nvoid ns::Foo::deep() {}\nint& Foo::operator[](int i) { return x; }\nvoid Foo::operator()() {}\nFoo::operator bool() const { return true; }\nFoo::operator const char*() const { return s; }\nvoid* Foo::operator new(size_t n) { return 0; }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "method:Foo::bar",
                "method:Foo::Foo",
                "method:Foo::~Foo",
                "method:Foo::operator==",
                "method:ns::Foo::deep",
                "method:Foo::operator[]",
                "method:Foo::operator()",
                "method:Foo::operator bool",
                "method:Foo::operator const char*",
                "method:Foo::operator new",
            ]
        );
        assert!(d[1..].iter().all(|u| u.kind == DeclKind::Method));
        assert_eq!(find(&d, "method:ns::Foo::deep").name, "ns::Foo::deep");
    }

    #[test]
    fn namespaces_are_not_in_keys_and_two_namespaces_do_not_make_overloads() {
        let src = "namespace a {\nvoid f(int x) {}\n}\nnamespace b {\nvoid f(char x) {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "func:f#2"]);
    }

    #[test]
    fn overloads_in_one_scope_get_their_parameter_types() {
        let src = "void f() {}\nvoid f(int x, const std::string& s = \"\") {}\nvoid f(unsigned long long, int (*cb)(int), char* const* argv) {}\nvoid g(void) {}\nvoid g(int a[3]) {}\nvoid h(std::map<int, std::vector<int>> m) {}\nvoid h(int...) {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f()",
                "func:f(int,const std::string&)",
                "func:f(unsigned long long,int(*)(int),char*const*)",
                "func:g()",
                "func:g(int[3])",
                "func:h(std::map<int,std::vector<int>>)",
                "func:h(int...)",
            ]
        );
    }

    #[test]
    fn member_function_qualifiers_distinguish_overloads() {
        let src = "int Foo::get() const { return 1; }\nint Foo::get() { return 2; }\nint& Foo::ref() & { return x; }\nint&& Foo::ref() && { return x; }\nvoid Foo::n() noexcept {}\nvoid Foo::n(int) noexcept {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "method:Foo::get() const",
                "method:Foo::get()",
                "method:Foo::ref() &",
                "method:Foo::ref() &&",
                "method:Foo::n()",
                "method:Foo::n(int)",
            ]
        );
    }

    #[test]
    fn identical_overloads_fall_back_to_numbered_keys() {
        let src = "#if A\nvoid f(int) {}\n#else\nvoid f(int) {}\n#endif\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f(int)", "func:f(int)#2"]);
    }

    #[test]
    fn templates_are_transparent_and_specializations_keep_their_arguments() {
        let src = "template <typename T>\nT max_of(T a, T b) { return a; }\ntemplate <>\nint max_of<int>(int a, int b) { return a; }\ntemplate <typename T> struct hash;\ntemplate <> struct hash<Foo> {};\ntemplate <typename T> struct hash<Box<T>> {};\ntemplate <typename T>\nT Box<T>::get() const { return v; }\ntemplate <>\nint Box<int>::get() const { return 0; }\ntemplate <typename T>\nint Box<T*>::get() const { return 0; }\ntemplate <class T, int N, class... Ts>\nvoid Arr<T, N, Ts...>::fill() {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:max_of",
                "func:max_of<int>",
                "struct:hash<Foo>",
                "struct:hash<Box<T>>",
                "method:Box::get",
                "method:Box<int>::get",
                "method:Box<T*>::get",
                "method:Arr::fill",
            ]
        );
        // Only the primary template's header is a forward declaration.
        assert_eq!(find(&d, "func:max_of").start_line, 1);
        assert_eq!(find(&d, "func:max_of").name, "max_of");
        assert_eq!(find(&d, "struct:hash<Foo>").name, "hash<Foo>");
    }

    #[test]
    fn extern_c_with_a_single_declaration_is_that_declaration() {
        let src = "extern \"C\" void f();\nextern \"C\" int g(int x) { return x; }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        assert_eq!(range(&d, "func:f"), (1, 1));
    }

    #[test]
    fn extern_c_block_is_a_container() {
        let src = "#include <a>\nextern \"C\" {\nvoid f();\nint g(int);\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "func:g"]);
        assert_eq!(range(&d, "header"), (1, 2));
        assert_eq!(range(&d, "func:g"), (4, 5), "the closing brace");
    }

    // --- classes ---

    #[test]
    fn class_is_split_into_head_and_inline_definitions() {
        let src = "class Foo : public Base {\n public:\n  Foo();\n  explicit Foo(int x) : x_(x) {}\n  ~Foo() override;\n  Foo(const Foo&) = default;\n  Foo& operator=(Foo&&) = delete;\n  int get() const { return x_; }\n  void set(int v);\n  friend class Baz;\n  using Alias = int;\n  static constexpr int kMax = 3;\n\n private:\n  int x_;\n};\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:Foo", "method:Foo::Foo", "method:Foo::get"]
        );
        assert_eq!(
            range(&d, "class:Foo"),
            (1, 3),
            "head: through the declaration-only constructor"
        );
        assert_eq!(range(&d, "method:Foo::Foo"), (4, 4));
        assert_eq!(
            range(&d, "method:Foo::get"),
            (5, 16),
            "declarations after a unit ride into the next one, the last takes the end"
        );
        assert_eq!(find(&d, "class:Foo").kind, DeclKind::Class);
        assert_eq!(find(&d, "method:Foo::get").kind, DeclKind::Method);
        assert_eq!(find(&d, "method:Foo::get").name, "Foo::get");
    }

    #[test]
    fn declaration_only_class_is_one_unit_with_its_semicolon() {
        let src = "class Foo {\n public:\n  Foo();\n  ~Foo();\n  void run();\n  int x;\n};\n\nstruct S { int a; };\nunion U { int a; float b; };\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Foo", "struct:S", "union:U"]);
        assert_eq!(range(&d, "class:Foo"), (1, 8));
        assert_eq!(find(&d, "struct:S").kind, DeclKind::Struct);
        assert_eq!(find(&d, "union:U").kind, DeclKind::Union);
    }

    #[test]
    fn access_specifiers_before_the_first_member_unit_belong_to_the_head() {
        let src =
            "class Foo {\n public:\n  int a;\n public:\n  void f() {}\n protected:\n  int b;\n};\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Foo", "method:Foo::f"]);
        assert_eq!(
            range(&d, "class:Foo"),
            (1, 4),
            "access specifiers before the first member unit are part of the head"
        );
        assert_eq!(range(&d, "method:Foo::f"), (5, 8));
    }

    #[test]
    fn access_specifier_after_a_member_unit_rides_into_the_next_one() {
        let src = "class Foo {\n  void f() {}\n private:\n  void g() {}\n};\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Foo", "method:Foo::f", "method:Foo::g"]);
        assert_eq!(range(&d, "method:Foo::f"), (2, 2));
        assert_eq!(range(&d, "method:Foo::g"), (3, 5));
    }

    #[test]
    fn nested_types_are_units_with_outer_names() {
        let src = "class Outer {\n public:\n  struct Inner {\n    int a;\n    void f() {}\n  };\n  enum class Mode { A, B };\n  enum Plain { X };\n  enum { Anon };\n  class Fwd;\n  union { int u; };\n  void g() {}\n};\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Outer",
                "struct:Outer::Inner",
                "method:Outer::Inner::f",
                "enum:Outer::Mode",
                "enum:Outer::Plain",
                "method:Outer::g"
            ]
        );
        assert_eq!(find(&d, "struct:Outer::Inner").name, "Outer::Inner");
        assert_eq!(find(&d, "enum:Outer::Mode").kind, DeclKind::Enum);
    }

    #[test]
    fn class_template_members_use_the_class_name_without_arguments() {
        let src = "template <typename T>\nclass Box {\n public:\n  T get() const { return v; }\n  template <typename U>\n  void put(U u) { v = u; }\n  T v;\n};\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:Box", "method:Box::get", "method:Box::put"]
        );
        assert_eq!(range(&d, "class:Box"), (1, 3));
    }

    #[test]
    fn class_defined_outside_its_enclosing_class_is_named_like_a_member() {
        let src = "template <typename K, class C>\nstruct SkipList<K, C>::Node {\n  Node(const K& k) : key(k) {}\n  K key;\n};\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["struct:SkipList::Node", "method:SkipList::Node::Node"]
        );
    }

    #[test]
    fn one_line_class_stays_one_unit() {
        let src = "struct P { int x; int get() const { return x; } };\nvoid f() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["struct:P", "func:f"]);
        assert_eq!(range(&d, "struct:P"), (1, 1));
    }

    #[test]
    fn struct_with_declarators_is_still_a_type_unit() {
        let src = "struct S { int a; } s;\nstruct { int b; } anon;\nint after;\n";
        let d = check(src);
        assert_eq!(keys(&d), ["struct:S", "var:anon", "var:after"]);
    }

    // --- other top-level units ---

    #[test]
    fn enums_types_vars_and_statements() {
        let src = "enum class E { A, B };\nenum Plain { P };\nenum { ANON_A, ANON_B };\nenum Fwd : int;\ntypedef unsigned long ulong;\ntypedef void (*callback)(int);\nusing X = std::vector<int>;\ntemplate <class T> concept C = true;\ntemplate <class T> using V = std::vector<T>;\nconstexpr int kMax = 3, kMin = 1;\nstatic std::string name;\nint arr[3] = {1, 2, 3};\nextern int shared;\nint* ptr = nullptr;\nint (*fp)(int) = nullptr;\ntemplate <class T> constexpr bool is_ok = true;\nint Foo::count = 0;\nstatic_assert(sizeof(int) == 4, \"x\");\nstatic_assert(true);\nQ_DECLARE_METATYPE(Foo);\nINSTANTIATE_TEST_SUITE_P(Prefix, Suite, ::testing::Values(1, 2));\nFOO(\"lit\");\nFOO();\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "enum:E",
                "enum:Plain",
                "enum:ANON_A",
                "type:ulong",
                "type:callback",
                "type:X",
                "type:C",
                "type:V",
                "var:kMax",
                "var:name",
                "var:arr",
                "var:shared",
                "var:ptr",
                "var:fp",
                "var:is_ok",
                "var:Foo::count",
                "stmt:static_assert",
                "stmt:static_assert#2",
                "stmt:Q_DECLARE_METATYPE:Foo",
                "stmt:INSTANTIATE_TEST_SUITE_P:Prefix",
                "stmt:FOO:lit",
                "stmt:FOO",
            ]
        );
        assert_eq!(find(&d, "type:callback").kind, DeclKind::Type);
        assert_eq!(
            find(&d, "stmt:Q_DECLARE_METATYPE:Foo").name,
            "Q_DECLARE_METATYPE"
        );
        assert_eq!(find(&d, "stmt:static_assert").name, "static_assert");
    }

    #[test]
    fn gtest_and_doctest_macros_are_units() {
        let src = "TEST(Suite, Name) {\n  EXPECT_EQ(1, 1);\n}\nTEST_F(Fixture,\n       Other) {\n}\nTEST_CASE(\"does a thing\") {\n  CHECK(true);\n}\nTEST_CASE(\"brace on next line\")\n{\n}\nTYPED_TEST(Typed, Works) {}\nBENCHMARK(BM_x);\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "macro:TEST(Suite,Name)",
                "macro:TEST_F(Fixture,Other)",
                "macro:TEST_CASE(\"doesathing\")",
                "macro:TEST_CASE(\"braceonnextline\")",
                "macro:TYPED_TEST(Typed,Works)",
                "stmt:BENCHMARK:BM_x",
            ]
        );
        assert_eq!(find(&d, "macro:TEST(Suite,Name)").kind, DeclKind::Macro);
        assert_eq!(find(&d, "macro:TEST(Suite,Name)").name, "TEST(Suite, Name)");
        assert_eq!(
            find(&d, "macro:TEST_F(Fixture,Other)").name,
            "TEST_F(Fixture, Other)"
        );
        assert_eq!(
            find(&d, "macro:TEST_CASE(\"doesathing\")").name,
            "TEST_CASE(\"does a thing\")"
        );
        assert_eq!(range(&d, "macro:TEST(Suite,Name)"), (1, 3));
        assert_eq!(range(&d, "macro:TEST_CASE(\"doesathing\")"), (7, 9));
        assert_eq!(range(&d, "macro:TEST_CASE(\"braceonnextline\")"), (10, 12));
    }

    #[test]
    fn doctest_block_is_not_a_syntax_error() {
        // `;` is MISSING after the call; the block that follows is a
        // top-level compound statement.
        let d = check("TEST_CASE(\"x\") {\n  int a = 1;\n}\n\nTEST_CASE(\"y\") {}\n");
        assert_eq!(
            keys(&d),
            ["macro:TEST_CASE(\"x\")", "macro:TEST_CASE(\"y\")"]
        );
    }

    #[test]
    fn local_classes_and_lambdas_are_not_units() {
        let src = "void f() {\n  struct Local { int a; void m() {} };\n  auto l = [](int x) { return x; };\n}\nvoid g() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
    }

    #[test]
    fn trailing_semicolon_after_a_definition_belongs_to_it() {
        let d = check("class A {};\nstruct B { void f() {} };\nint after;\n");
        assert_eq!(keys(&d), ["class:A", "struct:B", "var:after"]);
        assert_eq!(range(&d, "class:A"), (1, 1));
    }

    // --- namespaces ---

    #[test]
    fn namespaces_are_containers_never_units() {
        let src = "#include <a>\n\nnamespace app {\nnamespace {\n\nint counter = 0;\n\nvoid helper() {}\n\n}  // namespace\n\nvoid Foo::run() {}\n\n}  // namespace app\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["header", "var:counter", "func:helper", "method:Foo::run"]
        );
        assert_eq!(range(&d, "header"), (1, 5));
        assert_eq!(range(&d, "var:counter"), (6, 7));
        assert_eq!(
            range(&d, "func:helper"),
            (8, 11),
            "the anonymous namespace's closing line"
        );
        assert_eq!(range(&d, "method:Foo::run"), (12, 14));
    }

    #[test]
    fn compact_namespaces_and_inline_namespaces() {
        let src = "namespace a::b::c {\nvoid f() {}\n}\ninline namespace v1 {\nvoid g() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "func:g"]);
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "func:f"), (2, 3));
        assert_eq!(range(&d, "func:g"), (4, 6));
    }

    #[test]
    fn namespace_after_the_first_unit_rides_into_the_next_unit() {
        let src = "void f() {}\nnamespace n {\nvoid g() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        assert_eq!(range(&d, "func:g"), (2, 4));
    }

    #[test]
    fn module_directives_are_header_ish() {
        let src = "module;\n#include <a>\nexport module m;\nimport std;\nimport <x>;\nexport import :part;\n\nexport void f() {}\nint module_count;\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "var:module_count"]);
        assert_eq!(range(&d, "header"), (1, 7));
    }

    #[test]
    fn namespace_alias_is_header_ish() {
        let d = check("namespace fs = std::filesystem;\nvoid f() {}\n");
        assert_eq!(keys(&d), ["header", "func:f"]);
    }

    // --- preprocessor ---

    #[test]
    fn include_guard_is_unwrapped() {
        let src = "// License\n#ifndef FOO_H_\n#define FOO_H_\n\n#include <a>\n\nclass Foo {};\n\nvoid f() {}\n\n#endif  // FOO_H_\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:Foo", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 6));
        assert_eq!(range(&d, "func:f"), (9, 11), "#endif goes to the last unit");
    }

    #[test]
    fn include_guard_without_units_is_all_header() {
        let src = "#ifndef FOO_H\n#define FOO_H\n#include <a>\n#endif\n";
        let d = check(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
    }

    #[test]
    fn ifndef_that_does_not_wrap_the_file_is_an_ordinary_branch() {
        // The guard rule needs the `#endif` to be the file's last item.
        let src = "#ifndef X\nvoid f() {}\n#endif\nvoid g() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        assert_eq!(range(&d, "func:f"), (1, 3));
    }

    #[test]
    fn if_branches_are_flattened() {
        let src = "#include <a>\n#if defined(A)\nvoid f() {}\n#elif defined(B)\nvoid g() {}\n#else\nvoid h() {}\n#endif\nvoid i() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "func:g", "func:h", "func:i"]);
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(
            range(&d, "func:f"),
            (2, 4),
            "#if rides in, #elif is appended"
        );
        assert_eq!(range(&d, "func:g"), (5, 6), "#else is appended");
        assert_eq!(range(&d, "func:h"), (7, 8), "#endif is appended");
        assert_eq!(range(&d, "func:i"), (9, 9));
    }

    #[test]
    fn if_with_only_includes_before_the_first_unit_is_header() {
        let src = "#if X\n#include <a>\n#endif\nvoid f() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 3));
    }

    #[test]
    fn if_inside_a_class_flattens_members() {
        let src = "class Foo {\n  int a;\n#if X\n  void f() {}\n#endif\n  void g() {}\n};\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Foo", "method:Foo::f", "method:Foo::g"]);
        assert_eq!(range(&d, "method:Foo::f"), (3, 5));
    }

    // --- preprocessing (p1) ---

    #[test]
    fn preprocess_keeps_the_length_and_the_newlines() {
        let src = "QT_BEGIN_NAMESPACE\nclass Q_CORE_EXPORT Foo {\n  Q_OBJECT\n  Q_PROPERTY(int a\n             READ a)\n};\n#if __has_include(<x>)\n#endif\n";
        let out = preprocess(src.as_bytes());
        assert_eq!(out.len(), src.len());
        let a: Vec<usize> = src.match_indices('\n').map(|(i, _)| i).collect();
        let b: Vec<usize> = String::from_utf8(out)
            .unwrap()
            .match_indices('\n')
            .map(|(i, _)| i)
            .collect();
        assert_eq!(a, b);
    }

    #[test]
    fn preprocess_blanks_macro_only_lines() {
        let out = pre(
            "QT_BEGIN_NAMESPACE\nclass A {\n  Q_OBJECT\n  Q_DISABLE_COPY(A)  // c\n  Q_PROPERTY(int a\n             READ a)\n  ABSL_ATTRIBUTE_UNUSED\n};\nQT_END_NAMESPACE\n",
        );
        assert_eq!(
            out.split('\n').map(str::trim).collect::<Vec<_>>(),
            ["", "class A {", "", "// c", "", "", "", "};", "", ""]
        );
    }

    #[test]
    fn preprocess_keeps_macro_lines_that_are_code() {
        for src in [
            "TEST(A, B)\n{\n}\n",
            "TEST_CASE(\"x\") {\n}\n",
            "FOO(x);\n",
            "FOO(x) \\\n",
            "int x = FOO(1) + 2;\n",
            "Foo\n",
            "FOO { a }\n",
        ] {
            assert_eq!(pre(src), src, "{src:?}");
        }
    }

    #[test]
    fn preprocess_blanks_macros_between_the_class_key_and_the_name() {
        assert_eq!(
            pre(
                "class Q_CORE_EXPORT QFoo : public Base {};\nstruct FMT_API Bar;\nenum class FMT_API E { A };\nunion U {};\nclass MYEXPORT(1) MYATTR Baz {};\n"
            ),
            "class               QFoo : public Base {};\nstruct         Bar;\nenum class         E { A };\nunion U {};\nclass                    Baz {};\n"
        );
        // The macro-looking word is the name here.
        for src in [
            "class FOO final {};\n",
            "class FOO : public Base {};\n",
            "class FOO;\n",
            "template <class KEY, class VALUE> struct S {};\n",
        ] {
            assert_eq!(pre(src), src, "{src:?}");
        }
    }

    #[test]
    fn preprocess_rewrites_has_include_in_conditions() {
        assert_eq!(
            pre(
                "#if __has_include(<x/y.h>) && __has_cpp_attribute(nodiscard) > 0\n#elif __has_include_next(\"z\")\n#endif\n"
            ),
            "#if 1                      && 1                              > 0\n#elif 1                      \n#endif\n"
        );
        // Outside of `#if`, and in other directives, nothing is touched.
        let src = "#define H __has_include(<x>)\n#include <a>\n";
        assert_eq!(pre(src), src);
    }

    #[test]
    fn preprocess_blanks_attribute_macros_with_their_arguments() {
        assert_eq!(
            pre(
                "int x GUARDED_BY(mu_);\nABSL_MUST_USE_RESULT bool f();\nvoid g() ABSL_ATTRIBUTE_NORETURN;\nFMT_API void h();\nQ_DECL_EXPORT int i();\n"
            ),
            "int x                ;\n                     bool f();\nvoid g()                        ;\n        void h();\n              int i();\n"
        );
    }

    #[test]
    fn preprocess_turns_qt_signals_into_an_access_specifier() {
        assert_eq!(
            pre(
                "class A {\nsignals:\n  void s();\npublic slots:\n  void t();\nQ_SIGNALS:\n  void u();\npublic Q_SLOTS:\n};\n"
            ),
            "class A {\npublic :\n  void s();\npublic      :\n  void t();\npublic   :\n  void u();\npublic        :\n};\n"
        );
    }

    #[test]
    fn preprocess_skips_comments_strings_and_raw_strings() {
        let src = "// QT_BEGIN_NAMESPACE\n/* class Q_CORE_EXPORT A */\nconst char* s = \"Q_OBJECT GUARDED_BY(x)\";\nauto r = R\"x(\nQ_OBJECT\n)x\";\nchar c = '\"';\nint n = 1'000;\nint y; // don't\n";
        assert_eq!(pre(src), src);
    }

    #[test]
    fn qt_style_class_parses_after_preprocessing() {
        let src = "QT_BEGIN_NAMESPACE\n\nclass Q_CORE_EXPORT QThing : public QObject\n{\n    Q_OBJECT\n    Q_PROPERTY(int value READ value WRITE setValue NOTIFY valueChanged)\npublic:\n    explicit QThing(QObject *parent = nullptr);\n    int value() const { return m_value; }\nQ_SIGNALS:\n    void valueChanged(int);\npublic Q_SLOTS:\n    void setValue(int v);\n    Q_INVOKABLE void doIt() Q_DECL_NOEXCEPT;\nprivate:\n    Q_DISABLE_COPY(QThing)\n    int m_value;\n};\n\nQT_END_NAMESPACE\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:QThing", "method:QThing::value"]);
        assert_eq!(range(&d, "class:QThing"), (1, 8));
    }

    #[test]
    fn hashes_are_taken_from_the_original_text() {
        let a = check("class Q_CORE_EXPORT A {\n  Q_OBJECT\n  void f() {}\n};\n");
        let b = check("class Q_CORE_EXPORT A {\n  Q_GADGET\n  void f() {}\n};\n");
        assert_ne!(find(&a, "method:A::f").hash, find(&b, "method:A::f").hash);
    }

    // --- syntax errors (p2, p3) ---

    #[test]
    fn error_inside_a_body_is_tolerated() {
        let d = check("void f() { int a = ; }\nvoid g() {}\n");
        assert_eq!(keys(&d), ["func:f", "func:g"]);
    }

    #[test]
    fn error_inside_a_body_that_swallows_a_declaration_is_a_parse_error() {
        assert!(is_parse_error(
            "void f() {\n  int a = ;\n  x = [ foo(\n}\n\nint g(int x) {\n  return x;\n}\n"
        ));
    }

    #[test]
    fn short_error_outside_a_body_without_a_declaration_is_not_a_unit() {
        let src = "void f() {}\n\n@@ foo ## bar;\n\nvoid g() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        assert_eq!(range(&d, "func:g"), (3, 5), "the garbage rides into g");
    }

    #[test]
    fn error_outside_a_body_with_a_declaration_start_is_a_parse_error() {
        assert!(is_parse_error("void f() {}\nclass A : {\nvoid g() {}\n"));
    }

    #[test]
    fn long_error_outside_a_body_is_a_parse_error() {
        assert!(is_parse_error(
            "void f() {}\n)))\n(((\n]]]\n}}}\n)))\n(((\nvoid g() {}\n"
        ));
    }

    #[test]
    fn macro_that_breaks_a_declaration_is_detected_without_an_error_node() {
        // `MYMACRO namespace x {` reads as a function with a macro type; the
        // namespace body becomes its "body".
        assert!(is_parse_error(
            "MYMACRO namespace x {\nvoid f() {}\n}\nvoid g() {}\n"
        ));
        // An access label inside a "function body".
        assert!(is_parse_error(
            "class Foo {\n  void a();\n MYMACRO public:\n  void b() {}\n};\n"
        ));
        // A macro read as a return type with a body is just a function.
        assert!(!is_parse_error("MYTYPE FOO(int x) {\n  return x;\n}\n"));
    }

    #[test]
    fn invalid_utf8_and_nul_are_parse_errors() {
        assert!(CppLanguage.decls(b"int \xff;\n").is_err());
        assert!(CppLanguage.decls(b"int x;\0\n").is_err());
    }

    // --- review fixes ---

    #[test]
    fn absorbed_unit_extended_over_a_closing_line_takes_it_into_the_header() {
        let before = "#include <a>\nnamespace n {\nint v;\n}\nvoid f() {}\n";
        let after = "#include <a>\nnamespace n {\nint v;\nclass Fwd;\n}\nvoid f() {}\n";
        let b = check(before);
        let a = check(after);
        assert_eq!(find(&b, "func:f").hash, find(&a, "func:f").hash);
        assert_eq!(range(&a, "header"), (1, 5));
        assert_eq!(range(&a, "func:f"), (6, 6));

        let before = "#ifdef X\nint v;\n#endif\nvoid f() {}\n";
        let after = "#ifdef X\nint v;\n#include <x>\n#endif\nvoid f() {}\n";
        let b = check(before);
        let a = check(after);
        assert_eq!(find(&b, "func:f").hash, find(&a, "func:f").hash);
        assert_eq!(range(&a, "header"), (1, 4));
    }

    #[test]
    fn namespace_opener_after_the_first_unit_is_not_a_header_mark() {
        let before = "#include <a>\nnamespace {\nint helper_count = 0;\n}\nnamespace foo {\nvoid f() {}\n}\n";
        let after = "#include <a>\nnamespace {\nint helper_count = 0;\nvoid helper() {}\n}\nnamespace foo {\nvoid f() {}\n}\n";
        let b = check(before);
        let a = check(after);
        assert_eq!(find(&b, "func:f").hash, find(&a, "func:f").hash);
        assert_eq!(keys(&b), ["header", "var:helper_count", "func:f"]);
        assert_eq!(range(&b, "func:f"), (5, 7), "`namespace foo` rides in");
    }

    #[test]
    fn defines_before_the_first_breaker_are_header_items() {
        let before = "#include <a>\n#define Y\n#define Z\nvoid f() {}\n";
        let after = "#include <a>\nint x;\n#define Y\n#define Z\nvoid f() {}\n";
        let b = check(before);
        let a = check(after);
        assert_eq!(keys(&b), ["header", "func:f"]);
        assert_eq!(
            keys(&a),
            ["header", "func:f"],
            "x is absorbed with the defines"
        );
        assert_eq!(range(&a, "header"), (1, 4));
        // No breaker: the defines after the first unit stay units.
        let d = check("int x;\n#define Y 1\n");
        assert_eq!(keys(&d), ["var:x", "define:Y"]);
    }

    #[test]
    fn preprocess_leaves_names_and_arguments_alone() {
        for src in [
            "struct RELEASE_INFO { int a; };\n",
            "class HTTP_API_CLIENT {\n};\n",
            "enum class DEPRECATED_FLAGS { A, B };\n",
            "DECLARE_RELEASE_HOOK(foo);\n",
            "void f() {\n  REGISTER_API(bar);\n}\n",
            "TEST(FOO_API, Bar) {\n}\n",
            "struct FOO_INFO g_info;\n",
            "enum MODE g_mode = A;\n",
            "struct FOO_INFO make_info(int x);\n",
            "class FOO_API;\n"
                .replace("class FOO_API;", "struct RELEASE_INFO;")
                .as_str(),
        ] {
            assert_eq!(pre(src), src, "{src:?}");
        }
        // The definition head is still cleaned up.
        assert_eq!(
            pre(
                "class FMT_API format_error : public E {};\nclass Q_CORE_EXPORT QFoo;\nstruct MYMACRO Name<T> {};\n"
            ),
            "class         format_error : public E {};\nclass               QFoo;\nstruct         Name<T> {};\n"
        );
    }

    #[test]
    fn declarations_with_macro_looking_names_parse() {
        let src = "struct RELEASE_INFO {\n  int a;\n  void f() {}\n};\nclass HTTP_API_CLIENT {\n  void g() {}\n};\nTEST(FOO_API, Bar) {\n}\nstruct FOO_INFO g_info;\nstruct FOO_INFO make_info(int x);\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:RELEASE_INFO",
                "method:RELEASE_INFO::f",
                "class:HTTP_API_CLIENT",
                "method:HTTP_API_CLIENT::g",
                "macro:TEST(FOO_API,Bar)",
                "var:g_info",
                "func:make_info",
            ]
        );
    }

    #[test]
    fn preprocess_keeps_the_last_enumerator_on_its_own_line() {
        let src = "enum {\n  MIN_SIZE = 1,\n  MAX_SIZE\n};\nenum class E : int {\n  A,\n  LAST\n};\nQT_END\n";
        assert_eq!(
            pre(src),
            "enum {\n  MIN_SIZE = 1,\n  MAX_SIZE\n};\nenum class E : int {\n  A,\n  LAST\n};\n      \n"
        );
    }

    #[test]
    fn invented_semicolon_in_the_middle_of_a_line_degrades() {
        assert!(is_parse_error(
            "A::A() noexcept_if(true) : x_(0) {}\nvoid g() {}\n"
        ));
        // A macro call without its `;` is fine (it is blanked or rides along).
        let d = check("void f() {}\nFOO(x)\nvoid g() {}\n");
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        let d = check("void f() {}\nFOO(x)  // c\nstatic int y;\n");
        assert_eq!(keys(&d), ["func:f", "var:y"]);
        // doctest's block on the same line.
        let d = check("TEST_CASE(\"x\") { int a; }\nvoid g() {}\n");
        assert_eq!(keys(&d), ["macro:TEST_CASE(\"x\")", "func:g"]);
    }

    #[test]
    fn qualifier_macro_after_a_pointer_declarator_is_blanked() {
        assert_eq!(
            pre(
                "int* absl_nonnull p(int x);\nchar* RESTRICT q;\nT* const c;\nint a = b * c;\nx = p * q + 1;\n"
            ),
            "int*              p(int x);\nchar*          q;\nT* const c;\nint a = b * c;\nx = p * q + 1;\n"
        );
        let d = check(
            "const char* absl_nonnull what() const { return s; }\nstruct X {\n  int* absl_nullable p;\n  void f() {}\n};\n",
        );
        assert_eq!(keys(&d), ["func:what", "struct:X", "method:X::f"]);
    }

    #[test]
    fn attribute_between_the_export_macro_and_the_class_name() {
        let src = "class GTEST_API_ [[nodiscard]] Cardinality {\n public:\n  void f() {}\n};\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Cardinality", "method:Cardinality::f"]);
    }

    #[test]
    fn constructors_destructors_and_operators_start_declarations() {
        for line in [
            "A::A() : x_(0) {",
            "A::~A() {",
            "operator==(const A&) const",
            "bool A::operator==(const A& o) {",
            "A::operator bool() const {",
            "ns::A::A(int x) {",
        ] {
            assert!(decl_start(line), "{line}");
        }
        for line in ["call(x,", "x = A::A(1);", "return A(1);", "foo(bar(x)),"] {
            assert!(!decl_start(line), "{line}");
        }
    }

    #[test]
    fn body_error_swallowing_a_constructor_or_a_column_zero_line_degrades() {
        assert!(is_parse_error(
            "void A::f() {\n  call(x,\n}\nA::A() : x_(0) {\n}\nvoid A::g() {}\n"
        ));
        assert!(is_parse_error("my_inline A::A() : x_(0) {}\nvoid g() {}\n"));
    }

    #[test]
    fn conversion_operator_name_span_excludes_the_parameter_list() {
        let d = check("Foo::operator bool() const { return true; }\n");
        assert_eq!(
            find(&d, "method:Foo::operator bool").name_span,
            Some(NameSpan {
                line: 1,
                start_char: 5,
                end_char: 18
            })
        );
    }

    #[test]
    fn out_of_class_definitions_are_overloads_of_the_in_class_ones() {
        let src = "class Foo {\n  int get() const { return 1; }\n  int get(int) const;\n};\ninline int Foo::get(int i) const { return i; }\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Foo",
                "method:Foo::get() const",
                "method:Foo::get(int) const"
            ]
        );
    }

    #[test]
    fn pointer_to_member_variable_is_named_by_the_variable() {
        let d = check("int Foo::* ptr;\nint (Foo::*pm)(int) = nullptr;\n");
        assert_eq!(keys(&d), ["var:ptr", "var:pm"]);
    }

    #[test]
    fn overload_parameter_types_drop_names_defaults_comments_and_attributes() {
        let src = "void f(int /*c*/ a = 1) {}\nvoid f(int (*cb)(int), unsigned long long n) {}\nvoid f(std::map<int, int> const& m, int a[3]) {}\nvoid f([[maybe_unused]] volatile int* p, T&& t) {}\nvoid f(void) {}\nvoid g(const int& x) const & {}\nvoid g(const int& x) volatile {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f(int)",
                "func:f(int(*)(int),unsigned long long)",
                "func:f(std::map<int,int>const&,int[3])",
                "func:f(volatile int*,T&&)",
                "func:f()",
                "func:g(const int&) const &",
                "func:g(const int&) volatile",
            ]
        );
    }

    #[test]
    fn macro_words_glued_to_a_name_do_not_become_qualifiers() {
        let src = "void QT_FASTCALL comp_func_solid_Clear(int x) {}\nHRESULT STDMETHODCALLTYPE X::Get(int a) {}\nHB_EXTERN hb_script_t hb_unicode_script(int x);\nABSL_CONST_INIT std::atomic<int> min_log_level{0};\nvoid QT_FASTCALL Foo::bar() {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:comp_func_solid_Clear",
                "method:X::Get",
                "func:hb_unicode_script",
                "var:min_log_level",
                "method:Foo::bar",
            ]
        );
    }

    #[test]
    fn overload_scope_ignores_a_glued_macro_word() {
        let src = "class X {\n  int Get(int) const { return 1; }\n  int Get(char) const;\n};\nint STDMETHODCALLTYPE X::Get(char) const { return 2; }\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:X",
                "method:X::Get(int) const",
                "method:X::Get(char) const"
            ]
        );
    }

    #[test]
    fn type_specifier_without_a_name_degrades_the_file() {
        assert!(is_parse_error(
            "enum class [[nodiscard]] E1 { A };\nvoid f() {}\n"
        ));
    }

    #[test]
    fn preprocess_keeps_operands_of_alternative_tokens() {
        let src =
            "bool f() { return a * b not_eq c; }\nint x = a & b xor c;\nint y = p * q and r;\n";
        assert_eq!(pre(src), src);
    }

    #[test]
    fn anonymous_enum_with_an_underlying_type_is_not_a_misread() {
        let d = check("enum : int { kMax = 3, kMin };\nenum : bool { A, B };\nvoid f() {}\n");
        assert_eq!(keys(&d), ["enum:kMax", "enum:A", "func:f"]);
        assert_eq!(find(&d, "enum:kMax").kind, DeclKind::Enum);
        let d = check("struct S {\n  enum : int { kMax = 3 };\n  void f() {}\n};\n");
        assert_eq!(keys(&d), ["struct:S", "method:S::f"]);
        // With the class keyword a name is lost: still a parse error.
        assert!(is_parse_error(
            "enum class [[nodiscard]] E1 { A };\nvoid f() {}\n"
        ));
    }

    #[test]
    fn error_in_the_middle_of_a_qualified_name_drops_the_qualifier() {
        let src = "struct QMetaMethod {\n    template <typename... Args>\n#ifdef Q_QDOC\n    bool\n#else\n    QtPrivate::Invoke::IfNotOldStyleArgs<bool, Args...>\n#endif\n    invoke(QObject *obj, Args &&... arguments) const\n    {\n        return 1;\n    }\n};\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["struct:QMetaMethod", "method:QMetaMethod::invoke"]
        );
    }

    // --- deep trees ---

    /// Runs `outline` on a thread with a 2 MB stack: a walk that recurses
    /// once per tree level dies there on a tree 50,000 levels deep.
    fn outline_on_small_stack(src: String) -> Outline {
        std::thread::Builder::new()
            .stack_size(2 << 20)
            .spawn(move || outline("deep.cpp", src.as_bytes()))
            .unwrap()
            .join()
            .expect("outline must not overflow the stack or panic")
    }

    #[test]
    fn very_deep_broken_trees_do_not_overflow_the_stack() {
        let n = 50_000;
        // An unclosed `(` before a long expression.
        let long_expr = format!("int a = (1{};\nvoid f() {{}}\n", " + 1".repeat(n));
        let _ = outline_on_small_stack(long_expr);
        // Nested parentheses and braces that never close.
        let _ = outline_on_small_stack(format!("void f() {{\n  x = {};\n}}\n", "(".repeat(n)));
        let _ = outline_on_small_stack(format!("{}\nvoid g() {{}}\n", "{".repeat(n)));
        let _ = outline_on_small_stack(format!("void g() {{}}\n{}", "namespace a { ".repeat(n)));
        let _ = outline_on_small_stack(format!("{} int x;\n", "template <class T> ".repeat(n)));
        let _ = outline_on_small_stack(format!("{}\n", "A::".repeat(n)));
        let _ = outline_on_small_stack(format!("{}void f();\n", "extern \"C\" ".repeat(n)));
        // A valid but absurd chain: it must still split or degrade.
        let chain = format!("int a = 1{};\nvoid f() {{}}\n", " + 1".repeat(n));
        let _ = outline_on_small_stack(chain);
        let elifs = format!(
            "#if A\n{}#endif\nvoid f() {{}}\n",
            "#elif B\nint x;\n".repeat(n)
        );
        let _ = outline_on_small_stack(elifs);
    }

    #[test]
    fn deep_declaration_nesting_is_a_parse_error() {
        let ns = format!("{}{}", "namespace a { ".repeat(150), "}".repeat(150));
        assert!(is_parse_error(&ns));
        let ok = format!(
            "{}void f() {{}}\n{}\n",
            "namespace a { ".repeat(20),
            "}".repeat(20)
        );
        assert!(!is_parse_error(&ok));
    }

    // --- name spans ---

    #[test]
    fn name_span_points_at_the_name() {
        let src = "int add(int a) { return a; }\nvoid Foo::bar() {}\nclass Baz {\n  void m() {}\n};\nTEST(S, N) {}\nstruct 日本 {};\nint x;\n";
        let d = check(src);
        assert_eq!(
            find(&d, "func:add").name_span,
            Some(NameSpan {
                line: 1,
                start_char: 4,
                end_char: 7
            })
        );
        assert_eq!(
            find(&d, "method:Foo::bar").name_span,
            Some(NameSpan {
                line: 2,
                start_char: 10,
                end_char: 13
            })
        );
        assert_eq!(
            find(&d, "class:Baz").name_span,
            Some(NameSpan {
                line: 3,
                start_char: 6,
                end_char: 9
            })
        );
        assert_eq!(
            find(&d, "macro:TEST(S,N)").name_span,
            Some(NameSpan {
                line: 6,
                start_char: 0,
                end_char: 4
            })
        );
        assert_eq!(
            find(&d, "struct:日本").name_span,
            Some(NameSpan {
                line: 7,
                start_char: 7,
                end_char: 9
            })
        );
    }

    // --- the public entry ---

    #[test]
    fn outline_dispatches_cpp_extensions() {
        for path in [
            "a.cc", "a.cpp", "a.hpp", "a.h", "a.cxx", "a.tpp", "a.cppm", "a.inl",
        ] {
            assert!(
                matches!(outline(path, b"void f() {}\n"), Outline::Decls(_)),
                "{path}"
            );
        }
        assert!(matches!(
            outline("a.CPP", b"void f() {}\n"),
            Outline::Unsupported
        ));
    }

    #[test]
    fn crlf_line_endings_work() {
        let src = "#include <a>\r\n\r\nvoid f() {\r\n}\r\n\r\nclass A {\r\n  void g() {}\r\n};\r\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "class:A", "method:A::g"]);
    }

    // --- C (`.c` / `.h`, Issue #336) ---

    fn c_decls(src: &str) -> Vec<Decl> {
        match CLanguage.decls(src.as_bytes()) {
            Ok(d) => {
                assert_partitions(&d, line_count(src));
                d
            }
            Err(e) => panic!("expected successful parse, got {e:?}\nsrc:\n{src}"),
        }
    }

    fn h_decls(src: &str) -> Vec<Decl> {
        match CHeaderLanguage.decls(src.as_bytes()) {
            Ok(d) => {
                assert_partitions(&d, line_count(src));
                d
            }
            Err(e) => panic!("expected successful parse, got {e:?}\nsrc:\n{src}"),
        }
    }

    /// Whether `src` reads (without degrading) with exactly this grammar.
    fn reads_with(src: &str, grammar: Grammar) -> bool {
        decls_with(src.as_bytes(), &preprocess(src.as_bytes()), grammar, false).is_ok()
    }

    #[test]
    fn c_prototypes_before_the_first_definition_are_header() {
        let src = "#include <stdio.h>\n\nstatic int helper(int x);\nextern int shared(void);\nvoid run(const char *s);\n\n#define MAX 10\n\nstatic int helper(int x)\n{\n    return x + MAX;\n}\n\nvoid run(const char *s)\n{\n    printf(\"%s\", s);\n}\n";
        let d = c_decls(src);
        assert_eq!(keys(&d), ["header", "func:helper", "func:run"]);
        assert_eq!(range(&d, "header"), (1, 8));
        assert_eq!(range(&d, "func:helper"), (9, 13));
        // Without the `.c` rules the same text has overloads and prototype units.
        let h = h_decls(src);
        assert_eq!(
            keys(&h),
            [
                "header",
                "func:helper(int)",
                "func:shared",
                "func:run(const char*)",
                "define:MAX",
                "func:helper(int)#2",
                "func:run(const char*)#2",
            ]
        );
    }

    #[test]
    fn c_prototype_after_the_first_breaker_rides_into_the_next_unit() {
        let src =
            "int one(void) { return 1; }\n\nint two(void);\n\nint three(void) { return 3; }\n";
        let d = c_decls(src);
        assert_eq!(keys(&d), ["func:one", "func:three"]);
        assert_eq!(range(&d, "func:one"), (1, 2));
        assert_eq!(range(&d, "func:three"), (3, 5));
        // A prototype after the last unit is part of it.
        let d = c_decls("int one(void) { return 1; }\nint two(void);\n");
        assert_eq!(keys(&d), ["func:one"]);
    }

    #[test]
    fn c_prototype_between_simple_units_is_absorbed_into_the_header() {
        let src = "#include <a.h>\nint count;\nint f(int);\n\nint f(int x) { return x; }\n";
        let d = c_decls(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 4));
    }

    #[test]
    fn c_declaration_forms() {
        let src = r#"#include <stdio.h>

struct point { int x; int y; };
union u { int a; float b; };
enum color { RED, GREEN };
typedef struct node { struct node *next; } node_t;
typedef int (*cmp_fn)(const void *, const void *);

static const char *names[] = { "a", "b" };
int counter = 0;
void (*callback)(int);
struct ops { int (*open)(void); void (*close)(int); };

static int helper(void)
{
    return 0;
}

#define SQUARE(x) ((x) * (x))
int main(void) { return helper(); }
"#;
        let d = c_decls(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "struct:point",
                "union:u",
                "enum:color",
                "type:node_t",
                "type:cmp_fn",
                "var:names",
                "var:counter",
                "var:callback",
                "struct:ops",
                "func:helper",
                "define:SQUARE",
                "func:main",
            ]
        );
        assert_eq!(find(&d, "struct:ops").kind, DeclKind::Struct);
        assert_eq!(find(&d, "func:helper").kind, DeclKind::Func);
    }

    #[test]
    fn c_ifdef_branches_with_one_name_are_numbered_not_typed() {
        let src = "#ifdef WIN32\nint plat(void) { return 1; }\n#else\nint plat(void) { return 2; }\n#endif\n\nint plat(int x) { return x; }\n";
        let d = c_decls(src);
        assert_eq!(keys(&d), ["func:plat", "func:plat#2", "func:plat#3"]);
    }

    #[test]
    fn c_function_shaped_macro_without_a_return_type_is_a_macro_unit() {
        let src = "#include \"task.h\"\n\nTEST_IMPL(echo_server) {\n  return 0;\n}\n\nTEST_IMPL(tcp_bind)\n{\n  return 1;\n}\n\nDEFINE_RUN_ONCE_STATIC(ossl_init_x)\n{\n  return 1;\n}\n";
        assert!(reads_with(src, Grammar::C));
        let d = c_decls(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "macro:TEST_IMPL(echo_server)",
                "macro:TEST_IMPL(tcp_bind)",
                "macro:DEFINE_RUN_ONCE_STATIC(ossl_init_x)",
            ]
        );
        let m = find(&d, "macro:TEST_IMPL(echo_server)");
        assert_eq!(m.kind, DeclKind::Macro);
        assert_eq!(m.name, "TEST_IMPL(echo_server)");
        assert_eq!((m.start_line, m.end_line), (3, 6));
        let span = m.name_span.as_ref().expect("name span");
        assert_eq!((span.line, span.start_char, span.end_char), (3, 0, 9));
        // The same shape is a unit for `.h` (C++ grammar, then C) too.
        assert_eq!(keys(&h_decls(src)), keys(&d));
    }

    #[test]
    fn c_macro_with_a_type_argument_is_a_macro_unit() {
        // `macro_type_specifier` (a type in the parentheses) and a call with
        // two arguments (the doctest shape).
        let src = "TEST_IMPL(struct foo) { return 0; }\nTEST_IMPL(a_t*) { return 0; }\nTEST_IMPL(unsigned int) { return 0; }\nTEST_IMPL(const char *) { return 0; }\nTEST_IMPL(a, b) { return 0; }\n";
        assert!(reads_with(src, Grammar::C));
        let d = c_decls(src);
        assert_eq!(
            keys(&d),
            [
                "macro:TEST_IMPL(structfoo)",
                "macro:TEST_IMPL(a_t*)",
                "macro:TEST_IMPL(unsignedint)",
                "macro:TEST_IMPL(constchar*)",
                "macro:TEST_IMPL(a,b)",
            ]
        );
    }

    #[test]
    fn c_lowercase_macro_name_is_not_a_macro_unit() {
        // Not all caps: `foo(x) { … }` is the misread the p3 check degrades
        // the C grammar's reading of; the `.c` file is read again with the
        // C++ grammar, which sees a function.
        let src = "foo(x) { return 0; }\n";
        assert!(!reads_with(src, Grammar::C));
        assert_eq!(keys(&c_decls(src)), ["func:foo"]);
    }

    #[test]
    fn c_kr_parameters_and_variadics_and_lowercase_macros_read_as_functions() {
        let src = "int old(a, b)\n    int a;\n    char *b;\n{\n    return a;\n}\n\nstatic ossl_inline int g(int x, ...)\n{\n    return x;\n}\n\nossl_inline int h(void) { return 1; }\n";
        assert!(reads_with(src, Grammar::C));
        let d = c_decls(src);
        assert_eq!(keys(&d), ["func:old", "func:g", "func:h"]);
        assert_eq!(range(&d, "func:old"), (1, 7));
    }

    #[test]
    fn c_keywords_of_cpp_as_names_read_with_the_c_grammar() {
        let src = "#include <stdlib.h>\n\nstruct ops { int (*new)(void); int class; };\n\nint new = 0;\nint template;\n\nstatic struct ops table = { .new = 0, .class = 1 };\n\nint f(int this) { return this; }\n";
        assert!(reads_with(src, Grammar::C));
        assert!(!reads_with(src, Grammar::Cpp));
        let d = c_decls(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "struct:ops",
                "var:new",
                "var:template",
                "var:table",
                "func:f"
            ]
        );
    }

    #[test]
    fn h_include_guard_and_extern_c_wrapper() {
        let src = "#ifndef FOO_H\n#define FOO_H\n\n#include <stddef.h>\n\n#ifdef __cplusplus\nextern \"C\" {\n#endif\n\nint foo_open(const char *path);\nvoid foo_close(int fd);\nstatic inline int foo_twice(int x) { return x * 2; }\n\nstruct foo { int fd; };\n\n#ifdef __cplusplus\n}\n#endif\n\n#endif\n";
        let d = h_decls(src);
        // Prototypes are units in a header (the API itself), without the
        // parameter types while the names are unique.
        assert_eq!(
            keys(&d),
            [
                "header",
                "func:foo_open",
                "func:foo_close",
                "func:foo_twice",
                "struct:foo"
            ]
        );
        assert_eq!(find(&d, "func:foo_open").kind, DeclKind::Func);
        assert_eq!(range(&d, "header"), (1, 9));
    }

    #[test]
    fn h_with_cpp_keywords_as_names_is_read_again_with_the_c_grammar() {
        let src = "#include <stddef.h>\n\nstruct ops { int (*new)(void); int class; };\n\nint new = 0;\nint template;\n\nstatic struct ops table = { .new = 0, .class = 1 };\n\nstatic inline int is_new(int x) { return x != new; }\n";
        assert!(!reads_with(src, Grammar::Cpp));
        assert!(reads_with(src, Grammar::C));
        let d = h_decls(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "struct:ops",
                "var:new",
                "var:template",
                "var:table",
                "func:is_new"
            ]
        );
        // Other C++ extensions are not read again.
        assert!(CppLanguage.decls(src.as_bytes()).is_err());
        assert!(matches!(
            outline("a.cpp", src.as_bytes()),
            Outline::ParseError
        ));
        assert!(matches!(outline("a.h", src.as_bytes()), Outline::Decls(_)));
        // `.h` has no `.c`-only rules even when read as C: a prototype is a
        // unit and an overload gets its types.
        let d = h_decls(
            "#include <a.h>\nint template;\nint f(int);\nint f(int, int);\nint g(void) { return 0; }\n",
        );
        assert_eq!(
            keys(&d),
            [
                "header",
                "var:template",
                "func:f(int)",
                "func:f(int,int)",
                "func:g"
            ]
        );
    }

    #[test]
    fn c_file_that_only_the_cpp_grammar_reads_is_read_again_with_the_c_rules() {
        let src = "#include <vector>\n\nint a_proto(int);\nint helper(int);\n\nclass Thing {\n  int x;\n};\n\nint a_proto(int x) { return x; }\n";
        assert!(!reads_with(src, Grammar::C));
        assert!(reads_with(src, Grammar::Cpp));
        let d = c_decls(src);
        // `.c` rules: the prototypes are header, and no parameter types in
        // the key.
        assert_eq!(keys(&d), ["header", "class:Thing", "func:a_proto"]);
        assert_eq!(range(&d, "header"), (1, 5));
        assert_eq!(
            keys(&h_decls(src)),
            [
                "header",
                "func:a_proto(int)",
                "func:helper",
                "class:Thing",
                "func:a_proto(int)#2"
            ]
        );
    }

    #[test]
    fn c_file_no_grammar_reads_is_a_parse_error() {
        let src = "int f( {\n  return 1;\n";
        assert!(!reads_with(src, Grammar::C));
        assert!(!reads_with(src, Grammar::Cpp));
        assert!(CLanguage.decls(src.as_bytes()).is_err());
        assert!(CHeaderLanguage.decls(src.as_bytes()).is_err());
        assert!(matches!(
            outline("a.c", src.as_bytes()),
            Outline::ParseError
        ));
    }

    #[test]
    fn c_rules_follow_the_extension_not_the_grammar() {
        // Read by the C grammar or the C++ one, `.c` has the same keys.
        let c_only =
            "int f(int);\nstruct s { int new; };\nint template;\nint f(int x) { return x; }\n";
        assert!(reads_with(c_only, Grammar::C) && !reads_with(c_only, Grammar::Cpp));
        let cpp_only = "int f(int);\nclass s { int x; };\nint f(int x) { return x; }\n";
        assert!(reads_with(cpp_only, Grammar::Cpp) && !reads_with(cpp_only, Grammar::C));
        assert_eq!(
            keys(&c_decls(c_only)),
            ["header", "struct:s", "var:template", "func:f"]
        );
        assert_eq!(keys(&c_decls(cpp_only)), ["header", "class:s", "func:f"]);
    }

    fn cpp_decls(src: &str) -> Result<Vec<Decl>, ParseError> {
        CppLanguage.decls(src.as_bytes())
    }

    fn key_and_name(d: &[Decl]) -> Vec<(String, String)> {
        d.iter().map(|d| (d.key.clone(), d.name.clone())).collect()
    }

    #[test]
    fn c_macro_arguments_stop_at_the_closing_parenthesis() {
        // Whitespace and comments between `)` and `{` are not arguments, and
        // `.c` and `.cpp` agree.
        for src in [
            "TEST_IMPL(x) /* c */ {\n  return 0;\n}\n",
            "TEST_IMPL(x) // c\n{\n  return 0;\n}\n",
            "TEST_IMPL(x)\n{\n  return 0;\n}\n",
        ] {
            let c = c_decls(src);
            assert_eq!(
                key_and_name(&c),
                [("macro:TEST_IMPL(x)".to_string(), "TEST_IMPL(x)".to_string())],
                "{src}"
            );
            assert_eq!(key_and_name(&cpp_decls(src).unwrap()), key_and_name(&c));
        }
    }

    #[test]
    fn c_macro_shape_takes_one_plain_identifier_and_a_clean_body() {
        // A pointer / reference declarator in the parentheses is a misread in
        // both grammars, not a macro.
        for src in ["FOO (*x) { return 0; }\n", "FOO (&x) { return 0; }\n"] {
            assert!(cpp_decls(src).is_err(), "{src}");
            assert!(CLanguage.decls(src.as_bytes()).is_err(), "{src}");
        }
        // An initializer the C grammar reads as a body is not a macro: the
        // `.c` file is read again with the C++ grammar.
        for src in ["FOO (x) {\n .a = 1,\n};\n", "FOO (*x) {\n 1, 2\n};\n"] {
            assert!(!reads_with(src, Grammar::C), "{src}");
            assert_eq!(keys(&c_decls(src)), ["var:x"], "{src}");
        }
    }

    #[test]
    fn c_stray_blocks_are_not_swallowed_by_the_previous_unit() {
        // Each was a block silently taken into the unit before it (or a
        // wrong `macro`); now the C grammar's reading degrades and the `.c`
        // file is read again with the C++ grammar.
        let cases: [(&str, &[&str]); 5] = [
            (
                "int a(void) { return 0; }\nfoo(int x) {\n}\n",
                &["func:a", "func:foo"],
            ),
            (
                "int a(void) { return 0; }\nfoo(struct s) { return 0; }\n",
                &["func:a", "func:foo"],
            ),
            ("main() { return 0; }\n", &["func:main"]),
            ("foo(a, b) { return 0; }\n", &["func:foo"]),
            (
                "FOO(a, b) { }\nint f(void) { return 0; }\n",
                &["macro:FOO(a,b)", "func:f"],
            ),
        ];
        for (src, expected) in cases {
            assert!(
                !reads_with(src, Grammar::C) || expected[0].starts_with("macro"),
                "{src}"
            );
            assert_eq!(keys(&c_decls(src)), expected, "{src}");
        }
        // Only the C grammar refuses a block that no unit took; the C++
        // grammar keeps its established reading (the block rides into the
        // previous unit), which is also what a `.c` file read again with it
        // gets.
        let src = "int a(void) { return 0; }\n{ int x; }\n";
        assert!(!reads_with(src, Grammar::C));
        let d = cpp_decls(src).unwrap();
        assert_eq!(keys(&d), ["func:a"]);
        assert_eq!(range(&d, "func:a"), (1, 2));
        assert_eq!(keys(&c_decls(src)), ["func:a"]);
    }

    #[test]
    fn c_static_macro_is_read_again_with_the_cpp_grammar() {
        let src = "static TEST_IMPL(x) { return 0; }\n";
        assert!(!reads_with(src, Grammar::C));
        assert_eq!(keys(&c_decls(src)), ["macro:TEST_IMPL(x)"]);
    }

    #[test]
    fn c_macro_body_with_a_type_taking_macro_call_is_a_body() {
        // `CHK(unsigned long, a);` is an ERROR inside the body, not an
        // initializer: the macro unit stays (jemalloc's test files).
        let src = "#include \"t.h\"\n\nTEST_BEGIN(t) {\n  CHK(unsigned long, a);\n}\nTEST_END\n\nint template;\n";
        assert!(reads_with(src, Grammar::C));
        let d = c_decls(src);
        assert_eq!(keys(&d), ["header", "macro:TEST_BEGIN(t)", "var:template"]);
    }

    #[test]
    fn macro_looking_return_types_are_not_blanked() {
        // postgres: a typedef'd return type on its own line.
        let src = "int a(void) { return 0; }\n\nLOCKMODE\nlk(List *l)\n{\n    return 1;\n}\n\nint b(void) { return 0; }\n";
        assert_eq!(pre(src), src);
        assert_eq!(keys(&c_decls(src)), ["func:a", "func:lk", "func:b"]);
        assert_eq!(keys(&h_decls(src)), ["func:a", "func:lk", "func:b"]);
        assert_eq!(
            keys(&cpp_decls(src).unwrap()),
            ["func:a", "func:lk", "func:b"]
        );
        // openssl: `STACK_OF(X509_INFO)` on a line of its own.
        let src = "int a(void) { return 0; }\n\nSTACK_OF(X509_INFO)\n*pem_read(BIO *bp)\n{\n    return 0;\n}\n\nSTACK_OF(X509_INFO)\npem_write(BIO *bp)\n{\n    return 0;\n}\n\nint b(void) { return 0; }\n";
        assert_eq!(pre(src), src);
        assert_eq!(
            keys(&c_decls(src)),
            ["func:a", "func:pem_read", "func:pem_write", "func:b"]
        );
        // The type contains a word that looks like an attribute macro.
        let src = "int a(void) { return 0; }\nX509_ATTRIBUTE *g(int loc)\n{\n    return 0;\n}\nint b(void) { return 0; }\n";
        assert_eq!(pre(src), src);
        assert_eq!(keys(&c_decls(src)), ["func:a", "func:g", "func:b"]);
        assert_eq!(
            keys(&cpp_decls(src).unwrap()),
            ["func:a", "func:g", "func:b"]
        );
    }

    #[test]
    fn macros_in_front_of_declarations_are_still_blanked() {
        // Same-line macro before a name, a macro line before a type, a
        // macro line before another macro: not return types.
        assert_eq!(
            pre("FMT_API foo(int x) { return x; }\n"),
            "        foo(int x) { return x; }\n"
        );
        assert_eq!(
            pre("Q_OBJECT\nint f() { return 0; }\n"),
            "        \nint f() { return 0; }\n"
        );
        assert_eq!(
            pre("Q_OBJECT\nQ_PROPERTY(int x READ x)\nint f() { return 0; }\n").trim_start(),
            "int f() { return 0; }\n"
        );
    }

    #[test]
    fn control_statements_after_a_macro_line_are_not_function_names() {
        for stmt in [
            "if (x) {\n    x++;\n  }",
            "while (x) {\n    x--;\n  }",
            "switch (x) {\n    case 1: break;\n  }",
        ] {
            let src = format!(
                "int f(int x)\n{{\n  TRACE_ENTER\n  {stmt}\n  return 0;\n}}\n\nint g(void) {{ return 2; }}\n"
            );
            assert_eq!(
                pre(&src),
                src.replace("TRACE_ENTER", "           "),
                "{stmt}"
            );
            assert_eq!(keys(&c_decls(&src)), ["func:f", "func:g"], "{stmt}");
            assert_eq!(keys(&h_decls(&src)), ["func:f", "func:g"], "{stmt}");
            assert_eq!(
                keys(&cpp_decls(&src).unwrap()),
                ["func:f", "func:g"],
                "{stmt}"
            );
        }
    }
}
