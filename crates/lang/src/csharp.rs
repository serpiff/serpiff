//! C# declaration extraction via `tree-sitter-c-sharp` (docs/design.md §4,
//! "C#", Issue #335).
//!
//! `.cs` (case-sensitive, like every other extension — see
//! [`crate::is_csharp_path`]). The shape follows [`java`](crate::java): a
//! `class` / `struct` / `record` (also `record class` / `record struct`)
//! splits into a head unit plus one unit per member unit
//! ([`build_type_units`]), recursively for nested ones, with the outer
//! type's name prefixed to every name and key (`class:Outer.Inner`,
//! `method:Outer.Inner.M`). An `interface` (nested or not), an `enum` and a
//! `delegate` are each one unit. Nothing inside a method body is ever looked
//! at (local functions and lambdas never become units).
//!
//! ## Units
//!
//! - Type members that are units: `method_declaration`,
//!   `constructor_declaration` (named after the type, `C.C`),
//!   `destructor_declaration` (`C.~C`), `operator_declaration`
//!   (`C.operator +`), `conversion_operator_declaration`
//!   (`C.implicit operator int`), `indexer_declaration` (`C.this[]`), all
//!   [`DeclKind::Method`]; a nested type; a nested interface / enum /
//!   delegate. An explicit interface implementation is named with the
//!   interface (`C.IDisposable.Dispose`).
//! - A `property_declaration` is a unit ([`DeclKind::Property`],
//!   `property:C.P`) only when it has a body: an accessor with a `{ … }` /
//!   `=> …` body, or an expression-bodied `int P => x;`. An `event_declaration`
//!   is a unit when it has an accessor list (`add` / `remove`). Auto
//!   properties (`{ get; set; }`), fields and field-like events are
//!   head-ish: they extend the head while they precede the first member
//!   unit, otherwise ride into the next member unit (the last one, if
//!   nothing follows) — like Java's fields.
//! - At the top level, `using` / `global using` / `extern alias` /
//!   `[assembly: …]` / a file-scoped `namespace X;` are header-ish while
//!   they precede the first unit, and ride along into the next unit when
//!   they come later.
//! - A block `namespace X { … }` is not a unit and never reaches a key: its
//!   children are classified as if they sat at the top level. One that
//!   precedes every unit (nested or second ones too) puts its `namespace X {`
//!   line (and any `using` inside it) into the header; one that comes after
//!   the first unit is "something that is not a unit" and rides into the next
//!   unit. Its closing `}` belongs to the last unit inside it (or to the
//!   header, when nothing inside it is a unit).
//! - Top-level statements (`global_statement`, C# 9; a bare statement node
//!   inside a top-level `#if`) are one
//!   [`DeclKind::Stmt`] unit `stmt:top-level` from the first statement to
//!   the last (a statement that comes after some other unit starts a new
//!   one, which [`dedupe_keys`](crate::dedupe_keys) numbers `#2`). A local
//!   function written directly at the top level is its own
//!   [`DeclKind::Func`] unit `func:Name` and ends the running statement
//!   unit; functions nested inside it or inside methods are not units.
//! - Preprocessor: the grammar parses `#if … #elif … #else … #endif` as a
//!   node that wraps declarations, so it is flattened: the declarations
//!   inside are classified in place, `#if` rides into the next unit like a
//!   comment, and `#elif` / `#else` / `#endif` attach to the last unit of the
//!   same branch (its end is pushed down to cover the line; a branch without
//!   a unit leaves the line to the next one), as in [`swift`](crate::swift).
//!   Before a scope's first unit, an `#if` with no unit inside it but
//!   something header-ish (so `#if X` / `using A;` / `#endif` stays in the
//!   header) goes into the header through its `#endif`. `#region` / `#endregion` / `#nullable` / `#pragma`
//!   and the like are comments: they ride into the next unit.
//!
//! ## Keys
//!
//! Modifiers, attributes, type parameter *names* and a primary constructor's
//! parameters never reach a key — only the name is read. The number of type
//! parameters does (`class:Box<>`, `class:Box<,>`, and in the prefix of nested
//! types and members: `method:Box<>.M`, `class:Outer<>.Inner`), so `Foo` and
//! `Foo<T>` in one file do not collide; the displayed `name` stays `Box`. **Overloads**: a
//! member key is just its name, unless two or more method-like units end up
//! with the same key — then every one of them gets its parameter types
//! appended (`method:C.M(string,int)`, `method:C.M()`, see
//! [`apply_overload_types`]). A type's text has attributes and comments
//! removed and whitespace stripped (a tuple's element names are dropped); `ref` / `out` / `in` / `ref readonly`
//! stay in front of it (`ref int`, one space) since C# overloads on them,
//! while `params` / `this` / `scoped` and default values are dropped. A
//! method's own type parameters are not replaced (C# generics are not erased). A
//! static constructor's key always ends in `(static)` and is not counted as an
//! overload.
//! Whatever still collides is left to [`dedupe_keys`](crate::dedupe_keys)'s
//! `#2` (which is also what a `partial` type repeated in one file gets).
//!
//! ## Syntax errors
//!
//! `tree-sitter-c-sharp` cannot read some newer syntax. Like
//! [`swift`](crate::swift), an `ERROR` / `MISSING` node does not degrade the
//! file as long as each one sits inside a body ([`BODY_KINDS`]): a unit's
//! boundary comes from its declaration node and its hash from its raw
//! bytes — unless the misread runs on past the end of the body, i.e. the
//! error node's text has, on a line after its first, a line that starts a
//! declaration ([`starts_with_declaration`]); then the declarations after it
//! would fold into this unit, and the file is a [`ParseError`]. Any error
//! outside a body is a [`ParseError`] (the file degrades to a single unit).
//!
//! ## Same-line join
//!
//! A unit starting on the line the previous one syntactically ends on folds
//! into it ([`partition::merge_same_line`]), as for Java.
use std::cell::RefCell;
use std::collections::HashMap;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, RawUnit, UnitSpec, clamp_header_end, end_line, field, find_child_kind,
    maybe_span, merge_same_line, start_line, strip_whitespace, text,
};
use crate::{Decl, DeclKind, ParseError};

thread_local! {
    /// `tree_sitter::Parser` is not `Send`, so each thread gets its own,
    /// built once and reused (see [`go::PARSER`](crate::go)).
    static PARSER: RefCell<Parser> = RefCell::new(new_parser());
}

fn new_parser() -> Parser {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_c_sharp::LANGUAGE.into())
        .expect("tree-sitter-c-sharp grammar failed to load");
    parser
}

/// Rules for [`type_span`](crate::type_span): the type declaration kinds
/// (`record struct` is a `record_declaration` with a `struct` keyword).
/// Errors are tolerated as in [`CSharpLanguage::decls`](crate::Language::decls);
/// the type found must then contain none.
const TYPES: crate::type_decl::TypeTable = crate::type_decl::TypeTable {
    kinds: &[
        "class_declaration",
        "struct_declaration",
        "interface_declaration",
        "enum_declaration",
        "record_declaration",
    ],
    name: crate::type_decl::name_field,
    tolerate_errors: Some(type_errors_tolerated),
    end_line: crate::partition::end_line,
};

/// Rules for [`member_span`](crate::member_span): member declaration kinds
/// and the kinds the ancestor walk must not climb out of (the same shape as
/// Java's table, Issue #1313). Roslyn answers `definition` with a bare name
/// `Location`; the member found is the one whose own line range (attributes
/// and leading comments included) is wanted. `field_declaration` and
/// `event_field_declaration` own all their declarators; a `local_function_statement`
/// sits in a `block`, so the stop kinds keep a local out of the enclosing
/// method. Errors are tolerated as in `decls` (confined to bodies); the
/// member found must then contain none.
const MEMBERS: crate::member::MemberTable = crate::member::MemberTable {
    kinds: &[
        "method_declaration",
        "constructor_declaration",
        "destructor_declaration",
        "property_declaration",
        "indexer_declaration",
        "event_declaration",
        "event_field_declaration",
        "field_declaration",
        "operator_declaration",
        "conversion_operator_declaration",
        "enum_member_declaration",
        "class_declaration",
        "struct_declaration",
        "interface_declaration",
        "enum_declaration",
        "record_declaration",
        "delegate_declaration",
    ],
    stops: &[
        "parameter_list",
        "bracketed_parameter_list",
        "block",
        "arrow_expression_clause",
        "lambda_expression",
        "tuple_type",
        "constructor_initializer",
        "primary_constructor_base_type",
        "type_parameter_list",
    ],
    tolerate_errors: Some(type_errors_tolerated),
    anchor: crate::member::same_node,
    hoisted_comment_lists: &[],
    end_line: crate::member::node_end_line,
    stop_edge: member_stop_edge,
};

/// A name in a field's or property's initializer (`int a = Foo(out var v);`,
/// `int P { get; } = ...;`): tree-sitter-c-sharp 0.23 has no node around the
/// initializer, so the edge from the declarator's / property's `value` (or any
/// child of a `variable_declarator` that is not its `name`) is the stop.
fn member_stop_edge(parent: Node, child: Node) -> bool {
    match parent.kind() {
        "variable_declarator" => parent
            .child_by_field_name("name")
            .is_none_or(|name| name.id() != child.id()),
        "property_declaration" => parent
            .child_by_field_name("value")
            .is_some_and(|value| value.id() == child.id()),
        _ => false,
    }
}

fn type_errors_tolerated(root: Node, src: &[u8]) -> bool {
    root.kind() == "compilation_unit" && errors_confined_to_bodies(root, src)
}

/// [`crate::Language`] implementation for C#, backed by
/// `tree-sitter-c-sharp`.
pub struct CSharpLanguage;

impl crate::Language for CSharpLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_c_sharp::LANGUAGE.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        partition::validate_text(src)?;

        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .ok_or(ParseError)?;
        let root = tree.root_node();
        if root.kind() != "compilation_unit" || !errors_confined_to_bodies(root, src) {
            return Err(ParseError);
        }

        let mut cursor = root.walk();
        let children: Vec<Node> = root.named_children(&mut cursor).collect();
        let (header_end, raw_units) = classify_scope(&children, src, &Scope::Top, 0)?;

        let mut raw_units = merge_same_line(raw_units);
        apply_overload_types(&mut raw_units);
        let units: Vec<UnitSpec> = raw_units.into_iter().map(RawUnit::into_unit_spec).collect();

        partition::build_decls(
            src,
            HeaderSpec {
                name: String::new(),
                syntactic_end: header_end,
            },
            units,
        )
    }

    fn member_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        crate::member::find(&PARSER, &MEMBERS, src, line, character)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        crate::type_decl::find(&PARSER, &TYPES, src, line, character)
    }

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        crate::call_sites::collect(
            src,
            lines,
            || PARSER.with(|p| p.borrow_mut().parse(src, None)),
            csharp_call_name,
        )
    }
}

/// The identifier naming what a C# `invocation_expression` or
/// `object_creation_expression` calls (docs/design.md §72): `F` of `F()` /
/// `F<T>()`, `M` of `a.M()` / `this.M()` / `p->M()` / `a?.M()` /
/// `global::N.M()` (a member access whose `expression` is an
/// `alias_qualified_name`), `Foo` of `new Foo()` / `new A.Foo<T>()`. `: base(...)` /
/// `: this(...)`, `new()`, and callees or types of any other shape (`a[0]()`,
/// `(f)()`, `F()()`, `F!()`, `new int[3]`) are not named. A positional pattern
/// whose subpatterns read as expressions (`o is Point(1, 2)`, `case N.Foo(1):`,
/// a switch arm `Bar(1) => ...`) is an `invocation_expression` too, so its type
/// name is picked (accepted: such a pattern calls `Deconstruct`). Only looks one level into
/// the children: trees can be tens of thousands deep (#414).
fn csharp_call_name(node: Node) -> Option<Node> {
    let target = match node.kind() {
        "invocation_expression" => node.child_by_field_name("function")?,
        "object_creation_expression" => node.child_by_field_name("type")?,
        _ => return None,
    };
    name_of(target)
}

/// The identifier a callee / created type names: itself, the inner
/// identifier of a `generic_name`, or the `name` of a qualified or member
/// form (itself possibly a `generic_name`). The qualified / alias-qualified
/// forms serve the type of a `new` (`new A.Foo<T>()`, `new A::B()`); as an
/// invocation's `function` node-types.json allows them (via
/// `_name_invocation_pattern`) but in practice only when a positional pattern
/// is read as a `constant_pattern(invocation_expression ...)` (the `P` of
/// `o is global::P(1)`); an expression-position `global::F()` is an ERROR in
/// 0.23.5.
fn name_of(node: Node) -> Option<Node> {
    match node.kind() {
        "identifier" => Some(node),
        "generic_name" => first_identifier(node),
        "member_access_expression" | "qualified_name" | "alias_qualified_name" => {
            let name = node.child_by_field_name("name")?;
            match name.kind() {
                "identifier" => Some(name),
                "generic_name" => first_identifier(name),
                _ => None,
            }
        }
        "conditional_access_expression" => {
            let binding = node
                .named_children(&mut node.walk())
                .find(|c| c.kind() == "member_binding_expression")?;
            let name = binding.child_by_field_name("name")?;
            match name.kind() {
                "identifier" => Some(name),
                "generic_name" => first_identifier(name),
                _ => None,
            }
        }
        _ => None,
    }
}

fn first_identifier(generic: Node) -> Option<Node> {
    generic
        .named_children(&mut generic.walk())
        .find(|c| c.kind() == "identifier")
}

// --- syntax errors ---

/// The node kinds inside which an `ERROR` / `MISSING` node is tolerated —
/// see this module's doc ("Syntax errors").
const BODY_KINDS: &[&str] = &[
    "block",
    "arrow_expression_clause",
    "argument_list",
    "bracketed_argument_list",
    "initializer_expression",
    "switch_expression",
    "lambda_expression",
];

/// Whether every `ERROR` / `MISSING` node under `node` is tolerated: inside
/// one of the [`BODY_KINDS`] without swallowing a declaration
/// ([`swallows_a_declaration`]). Subtrees without any error are skipped
/// without being walked.
fn errors_confined_to_bodies(node: Node, src: &[u8]) -> bool {
    errors_tolerated(node, src, false)
}

/// Iterative, with an explicit stack: a syntax error can make the tree tens
/// of thousands of levels deep, which a recursive walk would turn into a
/// stack overflow (docs/design.md, "構文木のたどり方（スタック）", #414).
fn errors_tolerated(node: Node, src: &[u8], in_body: bool) -> bool {
    let mut stack = vec![(node, in_body)];
    while let Some((node, in_body)) = stack.pop() {
        if !node.has_error() {
            continue;
        }
        if node.is_error() || node.is_missing() {
            if !(in_body && !swallows_a_declaration(node, src)) {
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

/// Whether an error node covers text in which a line after its first starts
/// a declaration — the grammar misread something and kept going past the
/// end of the body, so the boundaries after it cannot be trusted.
fn swallows_a_declaration(node: Node, src: &[u8]) -> bool {
    let Ok(t) = node.utf8_text(src) else {
        return true;
    };
    t.lines().skip(1).any(starts_with_declaration)
}

/// Modifiers skipped before looking at what a line declares (`new` is here
/// too: `new Foo(x)` then reads as a call, `new void F()` as a method).
const MODIFIERS: &[&str] = &[
    "public",
    "private",
    "protected",
    "internal",
    "static",
    "sealed",
    "abstract",
    "virtual",
    "override",
    "async",
    "partial",
    "readonly",
    "unsafe",
    "extern",
    "new",
    "required",
    "file",
    "volatile",
    "const",
    "ref",
];

/// The subset of [`MODIFIERS`] that only a type member (never a local
/// variable or a statement) can carry: with one of these, a line of the
/// shape `<type> <name>` is a declaration even without a `(`.
const MEMBER_MODIFIERS: &[&str] = &[
    "public",
    "private",
    "protected",
    "internal",
    "sealed",
    "abstract",
    "virtual",
    "override",
    "partial",
    "extern",
    "required",
    "file",
];

/// Words that begin a statement or an expression: `return Foo(x)` reads
/// like `<type> <name>(` but is a call.
const STATEMENT_WORDS: &[&str] = &[
    "return",
    "await",
    "throw",
    "else",
    "case",
    "goto",
    "new",
    "yield",
    "using",
    "lock",
    "in",
    "out",
    "is",
    "as",
    "not",
    "and",
    "or",
    "when",
    "default",
    "typeof",
    "sizeof",
    "nameof",
    "checked",
    "unchecked",
    "if",
    "while",
    "for",
    "foreach",
    "switch",
    "catch",
    "fixed",
    "do",
    "try",
    "finally",
    "break",
    "continue",
    // Query expression clauses.
    "select",
    "where",
    "orderby",
    "group",
    "join",
    "let",
    "from",
    "into",
    "on",
    "equals",
    "by",
    "ascending",
    "descending",
];

/// Whether `line` starts a declaration: after attributes (`[X]`) and
/// [`MODIFIERS`], one of
/// - `class` / `struct` / `interface` / `enum` / `delegate` / `namespace` /
///   `event` / `record` followed by whitespace and a name;
/// - `~Name(` (a destructor);
/// - `Name(` with a [`MEMBER_MODIFIERS`] word or an attribute before it (a
///   constructor);
/// - `<type> <name>(` / `<type> <name><T>(` / `<type> operator` (a method or
///   an operator, the type being a name with dots and type arguments, a
///   tuple, and `?` / `[]` / `*` suffixes and the first word not one of
///   [`STATEMENT_WORDS`]);
/// - `<type> <name>` with a [`MEMBER_MODIFIERS`] word before it (a property
///   or a field).
fn starts_with_declaration(line: &str) -> bool {
    let mut rest = line.trim_start();
    let mut attribute = false;
    let mut member_modifier = false;
    let mut static_seen = false;
    loop {
        if rest.starts_with('[') {
            rest = skip_balanced(rest, '[', ']').trim_start();
            attribute = true;
            continue;
        }
        let word = leading_word(rest);
        if MODIFIERS.contains(&word) && rest[word.len()..].starts_with(char::is_whitespace) {
            member_modifier |= MEMBER_MODIFIERS.contains(&word);
            static_seen |= word == "static";
            rest = rest[word.len()..].trim_start();
            continue;
        }
        break;
    }

    let word = leading_word(rest);
    let after_word = &rest[word.len()..];
    if matches!(
        word,
        "class" | "struct" | "interface" | "enum" | "delegate" | "namespace" | "event" | "record"
    ) && after_word.starts_with(char::is_whitespace)
        && after_word
            .trim_start()
            .starts_with(|c: char| c.is_alphabetic() || c == '_' || c == '@')
    {
        return true;
    }
    if let Some(after_tilde) = rest.strip_prefix('~') {
        let name = leading_word(after_tilde);
        return !name.is_empty() && after_tilde[name.len()..].trim_start().starts_with('(');
    }
    if word.is_empty() && !rest.starts_with('(') {
        return false;
    }
    if STATEMENT_WORDS.contains(&word) {
        return false;
    }
    if (member_modifier || attribute || static_seen)
        && !word.is_empty()
        && after_word.starts_with('(')
    {
        return true;
    }
    let Some(after_type) = skip_type(rest) else {
        return false;
    };
    // `(int) Math.Round(x)`: a parenthesized single type is a cast, not a
    // tuple type.
    if rest.starts_with('(') && !tuple_has_comma(rest) {
        return false;
    }
    let after_ws = after_type.trim_start();
    if after_ws.len() == after_type.len() {
        return false;
    }
    if leading_word(after_ws) == "operator" {
        return true;
    }
    // The name may be qualified by an explicit interface (`IFoo<int>.Get`).
    let Some(after_name) = skip_qualified_name(after_ws) else {
        return false;
    };
    let name = &after_ws[..after_ws.len() - after_name.len()];
    let tail = after_name.trim_start();
    if tail.starts_with('(') || member_modifier {
        return true;
    }
    // An indexer: `int this[int i] => i;`.
    if tail.starts_with('[') && (name == "this" || name.ends_with(".this")) {
        return true;
    }
    // A property with a body: `int P {`. (`int P =>` is left out: it also
    // reads like a switch expression arm.) `x switch {` and `x with {` are
    // expressions.
    tail.starts_with('{') && !matches!(name, "switch" | "with")
}

/// The identifier (`[A-Za-z0-9_@]*`, Unicode letters too) `s` starts with.
fn leading_word(s: &str) -> &str {
    let len = s
        .find(|c: char| !(c.is_alphanumeric() || c == '_' || c == '@'))
        .unwrap_or(s.len());
    &s[..len]
}

/// `s` past a leading balanced `open ... close` group, or `""` when it is
/// not closed, or `s` unchanged if it does not start with `open`.
fn skip_balanced(s: &str, open: char, close: char) -> &str {
    if !s.starts_with(open) {
        return s;
    }
    let mut depth = 0usize;
    for (i, c) in s.char_indices() {
        if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return &s[i + c.len_utf8()..];
            }
        }
    }
    ""
}

/// Whether the parenthesized group `s` starts with has a `,` at its own
/// level (a tuple type, as opposed to a cast).
fn tuple_has_comma(s: &str) -> bool {
    let mut depth = 0usize;
    for c in s.chars() {
        match c {
            '(' | '<' | '[' => depth += 1,
            ')' | '>' | ']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return false;
                }
            }
            ',' if depth == 1 => return true,
            _ => {}
        }
    }
    false
}

/// `s` past a leading name with dots or `::` and `<...>` type arguments
/// (`A.B<C>.D`), `None` if it does not start with an identifier.
fn skip_qualified_name(s: &str) -> Option<&str> {
    let mut rest = s;
    loop {
        let word = leading_word(rest);
        if word.is_empty() {
            return None;
        }
        rest = &rest[word.len()..];
        if rest.starts_with('<') {
            rest = skip_balanced(rest, '<', '>');
        }
        if let Some(next) = rest.strip_prefix("::").or_else(|| rest.strip_prefix('.')) {
            rest = next;
        } else {
            return Some(rest);
        }
    }
}

/// `s` past a leading type: a tuple `(int a, int b)` or a possibly
/// qualified name (`A.B`, `global::A`) with an optional `<...>` argument
/// list, then any number of `?`, `*` and `[...]` suffixes. `None` if `s`
/// does not start with one.
fn skip_type(s: &str) -> Option<&str> {
    let mut rest = if s.starts_with('(') {
        skip_balanced(s, '(', ')')
    } else {
        skip_qualified_name(s)?
    };
    loop {
        if let Some(next) = rest.strip_prefix('?').or_else(|| rest.strip_prefix('*')) {
            rest = next;
        } else if rest.starts_with('[') {
            rest = skip_balanced(rest, '[', ']');
        } else {
            return Some(rest);
        }
    }
}

// --- classification ---

/// The enclosing types' names in front of a member's or nested type's own
/// name: `name` is the displayed form (`Outer.Inner.`) and `key` the one in
/// the key, which also carries each type's number of type parameters
/// (`Outer<>.Inner.`). Both are empty at the top level.
#[derive(Clone, Default)]
struct Prefix {
    name: String,
    key: String,
}

/// Where a list of sibling nodes sits: the file's top level (a block
/// namespace's children too), or a type's body (whose members are named
/// `<prefix><name>`).
enum Scope {
    Top,
    Type { prefix: Prefix },
}

impl Scope {
    /// The prefix for a nested type's own name (`Outer.` for a type inside
    /// `Outer`; empty at the top level).
    fn prefix(&self) -> Prefix {
        match self {
            Scope::Top => Prefix::default(),
            Scope::Type { prefix } => prefix.clone(),
        }
    }
}

/// `<>` / `<,>` / ... for a type with 1 / 2 / ... type parameters (the way
/// `typeof` writes an unbound generic), empty for a type without any. This
/// is what tells `Foo` from `Foo<T>` in a key.
fn arity_suffix(node: Node) -> String {
    let list =
        field(node, "type_parameters").or_else(|| find_child_kind(node, "type_parameter_list"));
    let Some(list) = list else {
        return String::new();
    };
    let mut cursor = list.walk();
    let n = list
        .named_children(&mut cursor)
        .filter(|c| c.kind() == "type_parameter")
        .count();
    if n == 0 {
        String::new()
    } else {
        format!("<{}>", ",".repeat(n - 1))
    }
}

/// What a scope has collected so far: the end of the last header-ish item
/// before the first unit, and the flattened units.
#[derive(Default)]
struct ScopeState {
    header_end: Option<u32>,
    units: Vec<RawUnit>,
}

impl ScopeState {
    /// A header-ish item: extends the header/head while no unit exists yet;
    /// afterwards it rides along into the next unit.
    fn header_ish(&mut self, node: Node) {
        if self.units.is_empty() {
            self.header_end = Some(end_line(node));
        }
    }

    /// Pushes the end of the last unit at or after index `from` down to
    /// `line` (a closing brace, `#else`, `#endif`).
    fn extend_last_from(&mut self, from: usize, line: u32) {
        if self.units.len() > from
            && let Some(last) = self.units.last_mut()
        {
            last.syntactic_end = last.syntactic_end.max(line);
        }
    }
}

/// Classifies a flat list of siblings into a header/head end candidate
/// plus the scope's flattened units. The candidate is the end of the last
/// header-ish item before the first unit, clamped to end before that unit's
/// own line ([`clamp_header_end`]).
fn classify_scope(
    nodes: &[Node],
    src: &[u8],
    scope: &Scope,
    depth: usize,
) -> Result<(Option<u32>, Vec<RawUnit>), ParseError> {
    let mut state = ScopeState::default();
    classify_nodes(nodes, src, scope, depth, &mut state)?;
    let header_end = match state.units.first() {
        Some(first) => state
            .header_end
            .and_then(|end| clamp_header_end(end, first.start_line)),
        None => state.header_end,
    };
    Ok((header_end, state.units))
}

/// The classification recurses once per nesting level of the *declarations*
/// (a class in a class, a namespace in a namespace, a nested `#if`), which is
/// a handful in real code. Anything deeper is not a file worth splitting (and
/// would eat the stack), so it is a [`ParseError`] (the same limit as the C++
/// splitter). Walks over the tree that can follow an arbitrarily deep *broken*
/// tree are iterative instead (docs/design.md, "構文木のたどり方（スタック）", #414).
/// The top-level list of siblings is level 0.
const MAX_NESTING: usize = 100;

fn is_trivia(kind: &str) -> bool {
    kind == "comment" || (kind.starts_with("preproc_") && kind != "preproc_if")
}

fn classify_nodes(
    nodes: &[Node],
    src: &[u8],
    scope: &Scope,
    depth: usize,
    state: &mut ScopeState,
) -> Result<(), ParseError> {
    if depth >= MAX_NESTING {
        return Err(ParseError);
    }
    for &node in nodes {
        let kind = node.kind();
        if is_trivia(kind) {
            continue;
        }
        match kind {
            "preproc_if" => {
                let header_before = state.header_end;
                let had_units = !state.units.is_empty();
                classify_preproc_branch(node, end_line(node), src, scope, depth, state)?;
                if !had_units && state.units.is_empty() && state.header_end != header_before {
                    state.header_end = Some(end_line(node));
                }
            }
            "class_declaration" | "struct_declaration" | "record_declaration" => {
                state
                    .units
                    .extend(build_type_units(node, &scope.prefix(), src, depth)?);
            }
            "interface_declaration" | "enum_declaration" | "delegate_declaration" => {
                state
                    .units
                    .push(simple_type_unit(node, &scope.prefix(), src)?);
            }
            _ => match scope {
                Scope::Top => classify_top_item(node, src, depth, state)?,
                Scope::Type { prefix } => classify_member(node, prefix, src, state)?,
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
    src: &[u8],
    scope: &Scope,
    depth: usize,
    state: &mut ScopeState,
) -> Result<(), ParseError> {
    // A loop over the `#elif` chain, not a recursion: the chain can be tens
    // of thousands of branches long (docs/design.md, "構文木のたどり方（スタック）", #414).
    let mut node = node;
    loop {
        let condition = field(node, "condition").map(|n| n.id());
        let alternative = field(node, "alternative");
        let mut cursor = node.walk();
        let body: Vec<Node> = node
            .named_children(&mut cursor)
            .filter(|c| Some(c.id()) != condition && Some(c.id()) != alternative.map(|a| a.id()))
            .collect();
        let before = state.units.len();
        classify_nodes(&body, src, scope, depth + 1, state)?;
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

fn classify_top_item(
    node: Node,
    src: &[u8],
    depth: usize,
    state: &mut ScopeState,
) -> Result<(), ParseError> {
    match node.kind() {
        "using_directive"
        | "extern_alias_directive"
        | "global_attribute"
        | "file_scoped_namespace_declaration" => state.header_ish(node),
        "namespace_declaration" => {
            let body = field(node, "body").ok_or(ParseError)?;
            let open_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;
            if state.units.is_empty() {
                state.header_end = Some(open_line);
            }
            let before = state.units.len();
            let mut cursor = body.walk();
            let children: Vec<Node> = body.named_children(&mut cursor).collect();
            classify_nodes(&children, src, &Scope::Top, depth + 1, state)?;
            if state.units.len() > before {
                state.extend_last_from(before, end_line(node));
            } else if state.units.is_empty() {
                state.header_end = Some(end_line(node));
            }
        }
        // `global_statement`; inside a top-level `#if` the grammar puts the
        // bare statement node there instead.
        k if k.ends_with("statement") => {
            if let Some(func) = top_level_local_function(node) {
                let name_node = field(func, "name").ok_or(ParseError)?;
                let name = text(name_node, src)?;
                // Local functions cannot be overloaded and a scope cannot
                // repeat a name, so the name alone is the key.
                state.units.push(RawUnit::simple(
                    DeclKind::Func,
                    name.clone(),
                    format!("func:{name}"),
                    maybe_span(name_node, src),
                    node,
                ));
                return Ok(());
            }
            match state.units.last_mut() {
                Some(last) if last.kind == DeclKind::Stmt => {
                    last.syntactic_end = last.syntactic_end.max(end_line(node));
                }
                _ => state.units.push(RawUnit::simple(
                    DeclKind::Stmt,
                    "top-level".to_string(),
                    "stmt:top-level".to_string(),
                    None,
                    node,
                )),
            }
        }
        _ => {}
    }
    Ok(())
}

/// The `local_function_statement` a top-level statement is, if it is one
/// (`global_statement` wraps it; inside a top-level `#if` it stands bare).
fn top_level_local_function(node: Node) -> Option<Node> {
    if node.kind() == "local_function_statement" {
        return Some(node);
    }
    if node.kind() != "global_statement" {
        return None;
    }
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .find(|c| c.kind() == "local_function_statement")
}

fn classify_member(
    node: Node,
    prefix: &Prefix,
    src: &[u8],
    state: &mut ScopeState,
) -> Result<(), ParseError> {
    let Some(unit) = member_unit(node, prefix, src)? else {
        // A field, an auto property, a field-like event, ...
        state.header_ish(node);
        return Ok(());
    };
    state.units.push(unit);
    Ok(())
}

/// The unit a type member makes, or `None` for a head-ish member.
fn member_unit(node: Node, prefix: &Prefix, src: &[u8]) -> Result<Option<RawUnit>, ParseError> {
    let kind = node.kind();
    let mut unit = match kind {
        "method_declaration" | "constructor_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = with_interface(node, &text(name_node, src)?, src)?;
            method_unit(prefix, name, maybe_span(name_node, src), node)
        }
        "destructor_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = format!("~{}", text(name_node, src)?);
            method_unit(prefix, name, maybe_span(name_node, src), node)
        }
        "operator_declaration" => {
            let op = field(node, "operator").ok_or(ParseError)?;
            let checked = if find_child_kind(node, "checked").is_some() {
                "checked "
            } else {
                ""
            };
            let name = with_interface(node, &format!("operator {checked}{}", text(op, src)?), src)?;
            method_unit(prefix, name, maybe_span(op, src), node)
        }
        "conversion_operator_declaration" => {
            let ty = field(node, "type").ok_or(ParseError)?;
            let direction = if find_child_kind(node, "implicit").is_some() {
                "implicit"
            } else {
                "explicit"
            };
            let checked = if find_child_kind(node, "checked").is_some() {
                "checked "
            } else {
                ""
            };
            let name = with_interface(
                node,
                &format!("{direction} operator {checked}{}", type_text(ty, src)?),
                src,
            )?;
            method_unit(prefix, name, maybe_span(ty, src), node)
        }
        "indexer_declaration" => {
            let name = with_interface(node, "this[]", src)?;
            let span = find_child_kind(node, "this").and_then(|n| maybe_span(n, src));
            method_unit(prefix, name, span, node)
        }
        "property_declaration" | "event_declaration" => {
            let has_body = if kind == "property_declaration" {
                property_has_body(node)
            } else {
                field(node, "accessors").is_some()
            };
            if !has_body {
                return Ok(None);
            }
            let name_node = field(node, "name").ok_or(ParseError)?;
            let own = with_interface(node, &text(name_node, src)?, src)?;
            let name = format!("{}{own}", prefix.name);
            let key = format!("property:{}{own}", prefix.key);
            RawUnit::simple(
                DeclKind::Property,
                name,
                key,
                maybe_span(name_node, src),
                node,
            )
        }
        _ => return Ok(None),
    };
    if unit.kind == DeclKind::Method {
        if is_static_constructor(node, src)? {
            // Always `(static)`, never counted as an overload, so adding an
            // instance constructor does not move its key.
            unit.key.push_str("(static)");
        } else {
            unit.overload_suffix = Some(parameter_types(node, src)?);
        }
    }
    Ok(Some(unit))
}

fn is_static_constructor(node: Node, src: &[u8]) -> Result<bool, ParseError> {
    if node.kind() != "constructor_declaration" {
        return Ok(false);
    }
    let mut cursor = node.walk();
    for m in node.children(&mut cursor) {
        if m.kind() == "modifier" && text(m, src)? == "static" {
            return Ok(true);
        }
    }
    Ok(false)
}

fn method_unit(
    prefix: &Prefix,
    name: String,
    span: Option<crate::NameSpan>,
    node: Node,
) -> RawUnit {
    let key = format!("method:{}{name}", prefix.key);
    let name = format!("{}{name}", prefix.name);
    RawUnit::simple(DeclKind::Method, name, key, span, node)
}

/// `name` preceded by an explicit interface specifier
/// (`IDisposable.Dispose`), if the node has one.
fn with_interface(node: Node, name: &str, src: &[u8]) -> Result<String, ParseError> {
    match find_child_kind(node, "explicit_interface_specifier") {
        Some(spec) => {
            let t = strip_whitespace(&text(spec, src)?);
            Ok(format!("{}{name}", t))
        }
        None => Ok(name.to_string()),
    }
}

/// Whether a property has a body: an accessor with a block or expression
/// body, or an expression-bodied property (`int P => x;`).
fn property_has_body(node: Node) -> bool {
    if let Some(value) = field(node, "value")
        && value.kind() == "arrow_expression_clause"
    {
        return true;
    }
    let Some(accessors) = field(node, "accessors") else {
        return false;
    };
    let mut cursor = accessors.walk();
    accessors
        .named_children(&mut cursor)
        .any(|a| a.kind() == "accessor_declaration" && field(a, "body").is_some())
}

/// A whole interface / enum / delegate as one unit.
fn simple_type_unit(node: Node, prefix: &Prefix, src: &[u8]) -> Result<RawUnit, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let own = text(name_node, src)?;
    let key_name = format!("{}{own}{}", prefix.key, arity_suffix(node));
    let name = format!("{}{own}", prefix.name);
    let (kind, key_prefix) = match node.kind() {
        "interface_declaration" => (DeclKind::Interface, "interface"),
        "enum_declaration" => (DeclKind::Enum, "enum"),
        _ => (DeclKind::Delegate, "delegate"),
    };
    let key = format!("{key_prefix}:{key_name}");
    Ok(RawUnit::simple(
        kind,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

/// Splits a `class` / `struct` / `record` into its head plus member units —
/// see this module's doc. `prefix` is the enclosing type's name plus `.`
/// (empty at the top level).
fn build_type_units(
    node: Node,
    prefix: &Prefix,
    src: &[u8],
    depth: usize,
) -> Result<Vec<RawUnit>, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let own = text(name_node, src)?;
    let type_name = format!("{}{own}", prefix.name);
    let key_name = format!("{}{own}{}", prefix.key, arity_suffix(node));
    let is_struct = node.kind() == "struct_declaration"
        || (node.kind() == "record_declaration" && find_child_kind(node, "struct").is_some());
    let (kind, key) = if is_struct {
        (DeclKind::Struct, format!("struct:{key_name}"))
    } else {
        (DeclKind::Class, format!("class:{key_name}"))
    };

    let mut head = RawUnit {
        kind,
        name: type_name.clone(),
        key,
        name_span: maybe_span(name_node, src),
        start_line: start_line(node),
        syntactic_end: end_line(node),
        overload_suffix: None,
    };
    // A record without a body (`record R(int X);`) is one unit.
    let Some(body) = field(node, "body") else {
        return Ok(vec![head]);
    };
    let opening_brace_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;
    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();

    let inner = Scope::Type {
        prefix: Prefix {
            name: format!("{type_name}."),
            key: format!("{key_name}."),
        },
    };
    let (head_end_candidate, mut inner_units) = classify_scope(&members, src, &inner, depth + 1)?;
    let Some(last) = inner_units.last_mut() else {
        return Ok(vec![head]);
    };
    last.syntactic_end = end_line(node);
    // Never before the `{` line: a head-ish member sharing its line with
    // the first member unit gets clamped to the line above it, which for a
    // one-line type is above the type itself. The same-line join then folds
    // that member unit into the head instead.
    head.syntactic_end =
        head_end_candidate.map_or(opening_brace_line, |e| e.max(opening_brace_line));
    let mut units = vec![head];
    units.append(&mut inner_units);
    Ok(units)
}

// --- overloads ---

/// A method-like member's parameter types in `(A,B...)` form, or `()` with
/// no parameters. Each type is its source text without attributes and
/// comments and with whitespace removed; `ref` / `out` / `in` /
/// `ref readonly` stay in front of it, `params` / `this` / `scoped` and
/// defaults are dropped.
fn parameter_types(node: Node, src: &[u8]) -> Result<String, ParseError> {
    let mut out = Vec::new();
    if let Some(params) = field(node, "parameters") {
        for i in 0..params.child_count() {
            let Some(child) = params.child(i) else {
                continue;
            };
            match child.kind() {
                "parameter" => {
                    let mut modifiers = Vec::new();
                    let mut cursor = child.walk();
                    for m in child.children(&mut cursor) {
                        if m.kind() == "modifier" {
                            let t = text(m, src)?;
                            if matches!(t.as_str(), "ref" | "out" | "in" | "readonly") {
                                modifiers.push(t);
                            }
                        }
                    }
                    let ty = match field(child, "type") {
                        Some(ty) => type_text(ty, src)?,
                        None => "_".to_string(),
                    };
                    modifiers.push(ty);
                    out.push(modifiers.join(" "));
                }
                // `params T[] name`: the grammar inlines these into the list.
                _ if params.field_name_for_child(i) == Some("type") => {
                    out.push(type_text(child, src)?);
                }
                _ => {}
            }
        }
    }
    Ok(format!("({})", out.join(",")))
}

/// A type node's text with attributes and comments dropped and whitespace
/// removed (`Dictionary<string, int>` → `Dictionary<string,int>`).
fn type_text(node: Node, src: &[u8]) -> Result<String, ParseError> {
    // An explicit stack, not a recursion: a tuple type can nest tens of
    // thousands of levels (docs/design.md, "構文木のたどり方（スタック）", #414).
    // Children are pushed in reverse so the text comes out in source order.
    let mut out = String::new();
    let mut stack = vec![node];
    while let Some(node) = stack.pop() {
        match node.kind() {
            "comment" | "attribute_list" | "attribute" => {}
            // `(int a, string b)` is `(int,string)`: element names are dropped.
            // `scoped Span<int>` is dropped like the `scoped` modifier.
            "tuple_element" | "scoped_type" => stack.extend(field(node, "type")),
            _ if node.child_count() == 0 => {
                out.push_str(&strip_whitespace(&text(node, src)?));
            }
            _ => {
                let mut cursor = node.walk();
                let children: Vec<Node> = node.children(&mut cursor).collect();
                stack.extend(children.into_iter().rev());
            }
        }
    }
    Ok(out)
}

/// Appends each method-like unit's parameter types to its key when more
/// than one unit shares that key (docs/design.md §4, "C#", overloads). Runs
/// after the same-line join so a unit that folded into its neighbor does
/// not count.
fn apply_overload_types(units: &mut [RawUnit]) {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for unit in units.iter().filter(|u| u.overload_suffix.is_some()) {
        *counts.entry(unit.key.clone()).or_insert(0) += 1;
    }
    for unit in units.iter_mut() {
        if let Some(types) = &unit.overload_suffix
            && counts.get(&unit.key).is_some_and(|&n| n > 1)
        {
            unit.key.push_str(types);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, NameSpan, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match CSharpLanguage.decls(src.as_bytes()) {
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
        CSharpLanguage.decls(src.as_bytes()).is_err()
    }

    // --- header ---

    #[test]
    fn empty_file_is_a_single_header() {
        let d = check("");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].key, "header");
    }

    #[test]
    fn usings_only_is_a_single_header() {
        let src = "// Copyright\nusing System;\nglobal using System.IO;\nusing static A.B;\nusing X = A.C;\nextern alias Y;\n";
        let d = check(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].end_line, 6);
    }

    #[test]
    fn header_runs_through_assembly_attributes_and_the_file_scoped_namespace() {
        let src = "/* License */\nusing System;\n\n[assembly: InternalsVisibleTo(\"T\")]\n[module: SkipLocalsInit]\n\nnamespace A.B;\n\n/// Doc\nclass A {}\n";
        let d = check(src);
        let h = find(&d, "header");
        assert_eq!((h.start_line, h.end_line), (1, 8));
        assert_eq!(h.name, "");
        assert_eq!(h.name_span, None);
        assert_eq!(
            range(&d, "class:A"),
            (9, 10),
            "the doc comment rides with A"
        );
    }

    #[test]
    fn no_using_means_no_header_decl() {
        let d = check("class A {}\n");
        assert_eq!(keys(&d), ["class:A"]);
    }

    #[test]
    fn leading_comment_without_usings_goes_to_the_first_unit() {
        let d = check("// comment\nclass A {}\n");
        assert_eq!(keys(&d), ["class:A"]);
        assert_eq!(range(&d, "class:A"), (1, 2));
    }

    #[test]
    fn using_sharing_a_line_with_the_first_unit_is_clamped() {
        let src = "using A;\nusing B; class C {}\n";
        let d = check(src);
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "class:C"), (2, 2));
    }

    #[test]
    fn late_using_rides_along_into_the_next_unit() {
        let src = "using A;\n\nclass X {}\n\nusing B;\nclass Y {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:X", "class:Y"]);
        assert_eq!(range(&d, "class:Y"), (5, 6));
    }

    #[test]
    fn comment_only_file_is_a_single_header() {
        let d = check("// nothing here\n/* at all */\n");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].end_line, 2);
    }

    // --- namespaces ---

    #[test]
    fn file_scoped_namespace_is_not_in_keys() {
        let src = "namespace App.Core;\n\npublic class A\n{\n    void F() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:A", "method:A.F"]);
    }

    #[test]
    fn block_namespace_puts_its_open_line_and_usings_in_the_header() {
        let src = "using System;\n\nnamespace App\n{\n    using System.IO;\n\n    public class A\n    {\n        void F() {}\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:A", "method:A.F"]);
        assert_eq!(range(&d, "header"), (1, 6));
        assert_eq!(range(&d, "class:A"), (7, 8));
        assert_eq!(
            range(&d, "method:A.F"),
            (9, 11),
            "the closing braces of the class and the namespace"
        );
    }

    #[test]
    fn block_namespace_without_usings_ends_the_header_at_its_open_brace() {
        let src = "namespace App {\n    class A {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:A"]);
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "class:A"), (2, 3));
    }

    #[test]
    fn one_line_block_namespace_clamps_the_header() {
        let src = "namespace C { class Z {} }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Z"]);
    }

    #[test]
    fn second_and_nested_namespaces_are_not_units() {
        let src = "namespace A\n{\n    class X {}\n}\n\nnamespace B\n{\n    using S;\n\n    namespace Inner\n    {\n        class Y {}\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:X", "class:Y"]);
        assert_eq!(
            range(&d, "class:X"),
            (3, 5),
            "the closing brace of A and the blank line go to X"
        );
        assert_eq!(
            range(&d, "class:Y"),
            (6, 14),
            "namespace B, its using and Inner ride with Y; the closing braces too"
        );
    }

    #[test]
    fn nested_block_namespaces_before_the_first_unit_are_all_in_the_header() {
        let src = "namespace A\n{\n    namespace B\n    {\n        class C {}\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:C"]);
        assert_eq!(range(&d, "header"), (1, 4));
        assert_eq!(range(&d, "class:C"), (5, 7));
    }

    #[test]
    fn a_second_block_namespace_before_any_unit_extends_the_header() {
        let src = "namespace A\n{\n    using X;\n}\n\nnamespace B\n{\n    using Y;\n\n    class C {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:C"]);
        assert_eq!(range(&d, "header"), (1, 9));
        assert_eq!(range(&d, "class:C"), (10, 11));
    }

    #[test]
    fn same_named_types_in_two_namespaces_get_hash_two() {
        let src = "namespace A { class T {} }\nnamespace B { class T {} }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:T", "class:T#2"]);
    }

    #[test]
    fn block_and_file_scoped_namespace_give_the_same_keys() {
        let a = decls("namespace N;\nclass A { void F() {} }\n");
        let b = decls("namespace N\n{\n    class A { void F() {} }\n}\n");
        let ka: Vec<_> = a
            .iter()
            .filter(|d| d.key != "header")
            .map(|d| &d.key)
            .collect();
        let kb: Vec<_> = b
            .iter()
            .filter(|d| d.key != "header")
            .map(|d| &d.key)
            .collect();
        assert_eq!(ka, kb);
    }

    // --- types ---

    #[test]
    fn class_splits_into_head_and_members() {
        let src = "namespace p;\n\n[Serializable]\npublic partial class Box<T>(int x) : Base where T : class\n{\n    private int n;\n    public int Auto { get; set; }\n\n    public Box() {}\n\n    /// <summary>Draws.</summary>\n    [Obsolete]\n    public U Draw<U>(U u) => u;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "class:Box<>",
                "method:Box<>.Box",
                "method:Box<>.Draw"
            ]
        );
        let head = find(&d, "class:Box<>");
        assert_eq!((head.kind, head.name.as_str()), (DeclKind::Class, "Box"));
        assert_eq!((head.start_line, head.end_line), (3, 8));
        let ctor = find(&d, "method:Box<>.Box");
        assert_eq!(
            (ctor.kind, ctor.name.as_str()),
            (DeclKind::Method, "Box.Box")
        );
        assert_eq!((ctor.start_line, ctor.end_line), (9, 10));
        assert_eq!(
            range(&d, "method:Box<>.Draw"),
            (11, 14),
            "doc comment and attribute ride with the method; the class's closing brace too"
        );
    }

    #[test]
    fn struct_and_record_kinds_and_keys() {
        let src = "struct S { void F() {} }\n\nrecord R(int X) { void G() {} }\n\nrecord class RC(int X) { void G() {} }\n\nrecord struct RS(int X) { void G() {} }\n\nreadonly record struct RS2(int X);\n\nref struct RF { void H() {} }\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:S",
                "class:R",
                "class:RC",
                "struct:RS",
                "struct:RS2",
                "struct:RF"
            ]
        );
        assert_eq!(find(&d, "struct:S").kind, DeclKind::Struct);
        assert_eq!(find(&d, "class:R").kind, DeclKind::Class);
        assert_eq!(find(&d, "struct:RS").kind, DeclKind::Struct);
    }

    #[test]
    fn struct_and_record_split_into_members() {
        let src = "public struct P\n{\n    public int X;\n\n    public int Len() => X;\n}\n\npublic record R(int A)\n{\n    public int Twice() => A * 2;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["struct:P", "method:P.Len", "class:R", "method:R.Twice"]
        );
        assert_eq!(range(&d, "struct:P"), (1, 4));
    }

    #[test]
    fn bodyless_record_is_one_unit() {
        let src = "public record R(int A, string B);\n\npublic record R2(int A) : R(A, \"\");\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:R", "class:R2"]);
        assert_eq!(range(&d, "class:R"), (1, 2));
    }

    #[test]
    fn type_without_member_units_is_one_unit() {
        let src = "class A\n{\n    int x;\n    public static int Y = 1;\n    public string Name { get; set; }\n}\n\nclass B {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "class:B"]);
        assert_eq!(range(&d, "class:A"), (1, 7));
    }

    #[test]
    fn interface_enum_and_delegate_are_one_unit_each() {
        let src = "public interface I<T> : J\n{\n    int X { get; }\n    void A();\n    void B() {}\n}\n\npublic enum Color : byte\n{\n    Red,\n    Green = 2,\n}\n\npublic delegate void Handler<T>(T value) where T : class;\n\ndelegate int Cmp(int a, int b);\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "interface:I<>",
                "enum:Color",
                "delegate:Handler<>",
                "delegate:Cmp"
            ]
        );
        assert_eq!(find(&d, "interface:I<>").kind, DeclKind::Interface);
        assert_eq!(find(&d, "enum:Color").kind, DeclKind::Enum);
        assert_eq!(find(&d, "delegate:Handler<>").kind, DeclKind::Delegate);
        assert_eq!(find(&d, "interface:I<>").name, "I");
    }

    #[test]
    fn several_top_level_types_in_one_file() {
        let src = "using System;\n\nclass A\n{\n    void A1() {}\n}\n\nstruct B {}\n\ninterface I {}\n\nenum E { X }\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "class:A",
                "method:A.A1",
                "struct:B",
                "interface:I",
                "enum:E"
            ]
        );
    }

    #[test]
    fn nested_types_split_recursively_with_outer_names() {
        let src = "class Outer\n{\n    int x;\n\n    struct Inner\n    {\n        int y;\n\n        void F() {}\n    }\n\n    void G() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Outer",
                "struct:Outer.Inner",
                "method:Outer.Inner.F",
                "method:Outer.G"
            ]
        );
        assert_eq!(range(&d, "class:Outer"), (1, 4));
        assert_eq!(find(&d, "struct:Outer.Inner").name, "Outer.Inner");
        assert_eq!(range(&d, "struct:Outer.Inner"), (5, 8));
        assert_eq!(range(&d, "method:Outer.Inner.F"), (9, 11));
        assert_eq!(range(&d, "method:Outer.G"), (12, 13));
    }

    #[test]
    fn nested_interface_enum_and_delegate_are_member_units() {
        let src = "class C\n{\n    interface I\n    {\n        void A();\n    }\n\n    enum E { X, Y }\n\n    delegate void D(int x);\n\n    record R(int A)\n    {\n        void G() {}\n    }\n\n    void F() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "interface:C.I",
                "enum:C.E",
                "delegate:C.D",
                "class:C.R",
                "method:C.R.G",
                "method:C.F"
            ]
        );
        assert_eq!(range(&d, "interface:C.I"), (3, 7));
        assert_eq!(find(&d, "delegate:C.D").name, "C.D");
    }

    #[test]
    fn one_line_type_is_one_unit() {
        let src = "class A { int x; void F() {} }\nclass B { void G() {} void H() {} }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "class:B"]);
        assert_eq!(range(&d, "class:A"), (1, 1));
    }

    #[test]
    fn class_head_and_member_sharing_a_line() {
        let src = "class A\n{\n    int x; void F() {}\n    void G() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F", "method:A.G"]);
        assert_eq!(range(&d, "class:A"), (1, 2));
        assert_eq!(range(&d, "method:A.F"), (3, 3));
    }

    #[test]
    fn allman_style_head_ends_at_the_brace_line() {
        let src = "public class A\n{\n    void F()\n    {\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F"]);
        assert_eq!(range(&d, "class:A"), (1, 2));
        assert_eq!(range(&d, "method:A.F"), (3, 6));
    }

    #[test]
    fn local_functions_and_lambdas_are_not_units() {
        let src = "class A\n{\n    void F()\n    {\n        void Local() {}\n        var f = (int x) => x;\n        class Nope {}\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F"]);
    }

    // --- members ---

    #[test]
    fn constructor_destructor_operator_conversion_and_indexer_are_methods() {
        let src = "class C\n{\n    public C() {}\n\n    ~C() {}\n\n    public static C operator +(C a, C b) => a;\n\n    public static bool operator ==(C a, C b) => true;\n\n    public static implicit operator int(C a) => 1;\n\n    public static explicit operator C(int a) => new C();\n\n    public int this[int i] => i;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.C",
                "method:C.~C",
                "method:C.operator +",
                "method:C.operator ==",
                "method:C.implicit operator int",
                "method:C.explicit operator C",
                "method:C.this[]"
            ]
        );
        for k in [
            "method:C.C",
            "method:C.~C",
            "method:C.operator +",
            "method:C.implicit operator int",
            "method:C.this[]",
        ] {
            assert_eq!(find(&d, k).kind, DeclKind::Method, "{k}");
        }
        assert_eq!(find(&d, "method:C.~C").name, "C.~C");
        assert_eq!(find(&d, "method:C.this[]").name, "C.this[]");
    }

    #[test]
    fn indexer_with_accessor_bodies_is_a_method_and_bodyless_indexers_too() {
        let src = "class C\n{\n    public int this[int i]\n    {\n        get { return i; }\n    }\n}\n\ninterface I\n{\n    int this[int i] { get; }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:C", "method:C.this[]", "interface:I"]);
    }

    #[test]
    fn explicit_interface_implementations_carry_the_interface_name() {
        let src = "class C : IDisposable, IFoo<int>\n{\n    void IDisposable.Dispose() {}\n\n    int IFoo<int>.Get() => 1;\n\n    int IFoo<int>.P => 3;\n\n    int IFoo<int>.Q { get { return 1; } }\n\n    int IBar.Auto { get; set; }\n\n    int IBar.this[int i] => i;\n\n    event EventHandler IBar.E { add { } remove { } }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.IDisposable.Dispose",
                "method:C.IFoo<int>.Get",
                "property:C.IFoo<int>.P",
                "property:C.IFoo<int>.Q",
                "method:C.IBar.this[]",
                "property:C.IBar.E"
            ]
        );
    }

    #[test]
    fn properties_with_bodies_are_units_and_auto_properties_are_not() {
        let src = "class C\n{\n    public int Auto { get; set; }\n    public int Init { get; init; } = 5;\n    public string Name { get; } = \"x\";\n\n    public int Full\n    {\n        get { return 1; }\n        set { }\n    }\n\n    public int Expr => 1;\n\n    public int Getter { get => 1; }\n\n    public int Mixed { get; private set { } }\n\n    public abstract int Abs { get; }\n\n    public int Last { get; set; }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "property:C.Full",
                "property:C.Expr",
                "property:C.Getter",
                "property:C.Mixed"
            ]
        );
        assert_eq!(find(&d, "property:C.Full").kind, DeclKind::Property);
        assert_eq!(find(&d, "property:C.Full").name, "C.Full");
        assert_eq!(range(&d, "class:C"), (1, 6));
        assert_eq!(
            range(&d, "property:C.Mixed"),
            (17, 22),
            "the abstract and trailing auto properties ride with it; the closing brace too"
        );
    }

    #[test]
    fn events_with_accessors_are_units_and_field_events_are_not() {
        let src = "class C\n{\n    public event EventHandler Plain;\n    public event EventHandler A, B;\n    public event EventHandler Semi { add { } remove { } }\n\n    public event Action Custom\n    {\n        add { }\n        remove { }\n    }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "property:C.Semi", "property:C.Custom"]
        );
        assert_eq!(range(&d, "class:C"), (1, 4));
        assert_eq!(find(&d, "property:C.Custom").kind, DeclKind::Property);
    }

    #[test]
    fn fields_constants_and_static_constructors_attach_by_position() {
        let src = "class A\n{\n    int a;\n    const int K = 1, L = 2;\n    static A() { a = 1; }\n\n    void F() {}\n\n    int b;\n\n    void G() {}\n\n    int c;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:A", "method:A.A(static)", "method:A.F", "method:A.G"]
        );
        assert_eq!(range(&d, "class:A"), (1, 4));
        assert_eq!(range(&d, "method:A.A(static)"), (5, 6));
        assert_eq!(
            range(&d, "method:A.G"),
            (9, 14),
            "the field before G rides with G; the trailing field and closing brace too"
        );
    }

    #[test]
    fn abstract_extern_and_partial_methods_are_units() {
        let src = "abstract partial class C\n{\n    protected abstract void A();\n\n    public static extern int Ext();\n\n    partial void P();\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "method:C.A", "method:C.Ext", "method:C.P"]
        );
    }

    #[test]
    fn trailing_field_after_a_nested_type_goes_to_its_last_member() {
        let src =
            "class Outer\n{\n    class In\n    {\n        void F() {}\n    }\n\n    int tail;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:Outer", "class:Outer.In", "method:Outer.In.F"]
        );
        assert_eq!(range(&d, "method:Outer.In.F"), (5, 9));
    }

    // --- keys ---

    #[test]
    fn modifiers_type_parameters_and_primary_constructors_stay_out_of_keys() {
        let src = "public sealed unsafe class Shape<T>(int a, T b) : Base<T> where T : struct\n{\n    protected internal virtual async Task<T> Run<R>(R r) => default;\n\n    public new static readonly int Z = 1;\n\n    private protected override string ToString() => \"\";\n\n    required public string Name { get => \"\"; }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Shape<>",
                "method:Shape<>.Run",
                "method:Shape<>.ToString",
                "property:Shape<>.Name"
            ]
        );
    }

    #[test]
    fn file_local_and_partial_types_have_plain_keys() {
        let src = "file class Hidden {}\n\npublic partial struct S {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Hidden", "struct:S"]);
    }

    #[test]
    fn a_type_and_its_generic_twin_do_not_collide() {
        let src = "class Conv\n{\n    public virtual void Write(object o) {}\n}\n\nclass Conv<T> : Conv\n{\n    public override void Write(object o) {}\n}\n\nclass Conv<K, V>\n{\n    void Write(object o) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Conv",
                "method:Conv.Write",
                "class:Conv<>",
                "method:Conv<>.Write",
                "class:Conv<,>",
                "method:Conv<,>.Write"
            ]
        );
        assert_eq!(find(&d, "class:Conv<,>").name, "Conv");
        assert_eq!(find(&d, "method:Conv<,>.Write").name, "Conv.Write");
    }

    #[test]
    fn type_parameter_counts_show_in_every_kind_of_type_and_nested_prefix() {
        let src = "struct S<T>\n{\n    void F() {}\n}\n\nrecord R<A, B, C>(A a)\n{\n    void G() {}\n}\n\ninterface I<T> {}\n\ninterface I {}\n\ndelegate void D<T>(T t);\n\ndelegate void D();\n\nclass Outer<T>\n{\n    class Inner<U, V>\n    {\n        void M() {}\n    }\n\n    class Plain\n    {\n        void N() {}\n    }\n\n    enum E { X }\n\n    int P => 1;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:S<>",
                "method:S<>.F",
                "class:R<,,>",
                "method:R<,,>.G",
                "interface:I<>",
                "interface:I",
                "delegate:D<>",
                "delegate:D",
                "class:Outer<>",
                "class:Outer<>.Inner<,>",
                "method:Outer<>.Inner<,>.M",
                "class:Outer<>.Plain",
                "method:Outer<>.Plain.N",
                "enum:Outer<>.E",
                "property:Outer<>.P"
            ]
        );
        assert_eq!(find(&d, "class:Outer<>.Inner<,>").name, "Outer.Inner");
        assert_eq!(find(&d, "method:Outer<>.Inner<,>.M").name, "Outer.Inner.M");
        assert_eq!(find(&d, "property:Outer<>.P").name, "Outer.P");
    }

    #[test]
    fn partial_type_repeated_in_one_file_gets_hash_two() {
        let src =
            "partial class C\n{\n    void A() {}\n}\n\npartial class C\n{\n    void B() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "method:C.A", "class:C#2", "method:C.B"]
        );
    }

    #[test]
    fn name_spans_point_at_the_name() {
        let src = "namespace n;\nclass  Foo\n{\n    public int  Bar() => 1;\n}\n";
        let d = check(src);
        assert_eq!(
            find(&d, "class:Foo").name_span,
            Some(NameSpan {
                line: 2,
                start_char: 7,
                end_char: 10
            })
        );
        assert_eq!(
            find(&d, "method:Foo.Bar").name_span,
            Some(NameSpan {
                line: 4,
                start_char: 16,
                end_char: 19
            })
        );
    }

    // --- overloads ---

    #[test]
    fn overloads_get_parameter_types_and_only_when_they_collide() {
        let src = "class C\n{\n    void Once() {}\n\n    void Add(string s) {}\n\n    void Add(int a, long b) {}\n\n    void Add() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.Once",
                "method:C.Add(string)",
                "method:C.Add(int,long)",
                "method:C.Add()"
            ]
        );
        assert_eq!(find(&d, "method:C.Add(string)").name, "C.Add");
    }

    #[test]
    fn ref_out_in_stay_in_the_overload_types() {
        let src = "class C\n{\n    void M(ref int a) {}\n\n    void M(out int a) {}\n\n    void M(in int a) {}\n\n    void M(ref readonly int a) {}\n\n    void M(int a) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.M(ref int)",
                "method:C.M(out int)",
                "method:C.M(in int)",
                "method:C.M(ref readonly int)",
                "method:C.M(int)"
            ]
        );
    }

    #[test]
    fn params_this_scoped_defaults_and_attributes_are_dropped_from_overload_types() {
        let src = "static class X\n{\n    static void M(this string s, params int[] rest) {}\n\n    static void M(scoped Span<int> a, int b = 3, [Foo] string c = null) {}\n\n    static void M(Dictionary<string, List<int>> d, (int a, string b) t, int? n, int[,] g) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:X",
                "method:X.M(string,int[])",
                "method:X.M(Span<int>,int,string)",
                "method:X.M(Dictionary<string,List<int>>,(int,string),int?,int[,])"
            ]
        );
    }

    #[test]
    fn overloaded_constructors_indexers_and_operators_are_disambiguated() {
        let src = "class C\n{\n    C() {}\n\n    C(int x) : this() {}\n\n    int this[int i] => i;\n\n    string this[string s] => s;\n\n    public static C operator +(C a, C b) => a;\n\n    public static C operator +(C a, int b) => a;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.C()",
                "method:C.C(int)",
                "method:C.this[](int)",
                "method:C.this[](string)",
                "method:C.operator +(C,C)",
                "method:C.operator +(C,int)"
            ]
        );
    }

    #[test]
    fn static_constructor_is_static_and_not_an_overload() {
        let src =
            "class C\n{\n    static C() {}\n\n    public C() {}\n\n    public C(int x) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.C(static)",
                "method:C.C()",
                "method:C.C(int)"
            ]
        );
    }

    #[test]
    fn a_lone_static_constructor_is_still_keyed_static() {
        let d = check("class C\n{\n    static C() {}\n\n    void F() {}\n}\n");
        assert_eq!(keys(&d), ["class:C", "method:C.C(static)", "method:C.F"]);
    }

    #[test]
    fn checked_operators_are_named_with_checked() {
        let src = "class C\n{\n    public static C operator checked +(C a, C b) => a;\n\n    public static C operator +(C a, C b) => a;\n\n    public static explicit operator checked int(C a) => 1;\n\n    public static explicit operator int(C a) => 1;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.operator checked +",
                "method:C.operator +",
                "method:C.explicit operator checked int",
                "method:C.explicit operator int"
            ]
        );
    }

    #[test]
    fn editing_one_member_leaves_the_others_hashes_alone() {
        let a = check("class S<T>\n{\n    void F() {}\n\n    int P => 1;\n\n    void G() {}\n}\n");
        let b = check(
            "class S<T>\n{\n    void F() {}\n\n    int P => 1;\n\n    void G() { X(); }\n}\n",
        );
        assert_eq!(find(&a, "class:S<>").hash, find(&b, "class:S<>").hash);
        assert_eq!(find(&a, "method:S<>.F").hash, find(&b, "method:S<>.F").hash);
        assert_eq!(
            find(&a, "property:S<>.P").hash,
            find(&b, "property:S<>.P").hash
        );
        assert_ne!(find(&a, "method:S<>.G").hash, find(&b, "method:S<>.G").hash);
    }

    #[test]
    fn generic_method_type_parameters_are_not_erased() {
        let src = "class C\n{\n    void F<T>(List<T> l) {}\n\n    void F<U>(List<U> l) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "method:C.F(List<T>)", "method:C.F(List<U>)"]
        );
    }

    #[test]
    fn identical_overload_types_fall_back_to_dedupe() {
        let src = "partial class C\n{\n    void F(int a) {}\n\n    void F(int b) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "method:C.F(int)", "method:C.F(int)#2"]
        );
    }

    #[test]
    fn overloads_in_different_types_do_not_collide() {
        let src = "class A\n{\n    void F() {}\n}\n\nclass B\n{\n    void F(int x) {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F", "class:B", "method:B.F"]);
    }

    // --- doc comments, attributes, directives ---

    #[test]
    fn doc_comments_attributes_and_regions_attach_to_the_following_declaration() {
        let src = "/// Type doc.\n[Serializable]\n[DebuggerDisplay(\"x\")]\npublic class A\n{\n    /// Field.\n    int n;\n\n    #region Methods\n\n    // line\n    /* block */\n    [Fact]\n    [Trait(\"a\", \"b\")]\n    public string F() => null;\n\n    #endregion\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F"]);
        assert_eq!(range(&d, "class:A"), (1, 8));
        assert_eq!(
            range(&d, "method:A.F"),
            (9, 18),
            "region, comments and attributes ride with F; #endregion and the brace too"
        );
    }

    #[test]
    fn nullable_pragma_and_define_directives_are_comments() {
        let src = "#define DEBUG\n#nullable enable\n#pragma warning disable 1591\nusing System;\n\n#nullable disable\nclass A {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:A"]);
        assert_eq!(range(&d, "header"), (1, 5));
        assert_eq!(range(&d, "class:A"), (6, 7));
    }

    #[test]
    fn if_rides_with_the_next_unit_and_else_endif_with_the_previous() {
        let src = "class A\n{\n    void F() {}\n\n#if X\n    void G() {}\n#else\n    void H() {}\n#endif\n\n    void I() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:A",
                "method:A.F",
                "method:A.G",
                "method:A.H",
                "method:A.I"
            ]
        );
        assert_eq!(range(&d, "method:A.F"), (3, 4));
        assert_eq!(range(&d, "method:A.G"), (5, 7), "#if before, #else after");
        assert_eq!(
            range(&d, "method:A.H"),
            (8, 10),
            "#endif and the blank line"
        );
        assert_eq!(range(&d, "method:A.I"), (11, 12));
    }

    #[test]
    fn elif_chain_is_flattened() {
        let src = "class A\n{\n#if X\n    void F() {}\n#elif Y\n    void G() {}\n#else\n    void H() {}\n#endif\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:A", "method:A.F", "method:A.G", "method:A.H"]
        );
        assert_eq!(range(&d, "method:A.F"), (3, 5));
        assert_eq!(range(&d, "method:A.G"), (6, 7));
        assert_eq!(range(&d, "method:A.H"), (8, 10));
    }

    #[test]
    fn if_around_usings_stays_in_the_header() {
        let src = "#if NET6_0\nusing System.Buffers;\n#endif\nusing System;\n\nclass A {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:A"]);
        assert_eq!(range(&d, "header"), (1, 5));
    }

    #[test]
    fn whole_file_wrapped_in_if() {
        let src = "#if FEATURE\nusing System;\n\nnamespace N\n{\n    class A\n    {\n        void F() {}\n    }\n}\n#endif\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:A", "method:A.F"]);
        assert_eq!(range(&d, "method:A.F").1, 11);
    }

    #[test]
    fn if_wrapping_a_whole_type_is_flattened() {
        let src = "using System;\n\n#if NET8_0_OR_GREATER\npublic class A\n{\n    void F() {}\n}\n#else\npublic class B {}\n#endif\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:A", "method:A.F", "class:B"]);
        assert_eq!(range(&d, "method:A.F"), (6, 8));
        assert_eq!(range(&d, "class:B"), (9, 10));
    }

    // --- top-level statements ---

    #[test]
    fn top_level_statements_are_one_unit() {
        let src =
            "using System;\n\nConsole.WriteLine(\"hi\");\nvar x = 1;\n\nreturn 0;\n\nclass A {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "stmt:top-level", "class:A"]);
        let s = find(&d, "stmt:top-level");
        assert_eq!((s.kind, s.name.as_str()), (DeclKind::Stmt, "top-level"));
        assert_eq!(s.name_span, None);
        assert_eq!((s.start_line, s.end_line), (3, 7));
    }

    #[test]
    fn top_level_local_functions_are_func_units() {
        let src = "using System;\n\nConsole.WriteLine(Twice(2));\n\nint Twice(int x) => x * 2;\n\nvoid Show(int x)\n{\n    void Inner() {}\n    var f = (int y) => y;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["header", "stmt:top-level", "func:Twice", "func:Show"]
        );
        let f = find(&d, "func:Twice");
        assert_eq!((f.kind, f.name.as_str()), (DeclKind::Func, "Twice"));
        assert_eq!(range(&d, "func:Twice"), (5, 6));
        assert_eq!(range(&d, "func:Show"), (7, 11));
        let span = f.name_span.expect("name span");
        assert_eq!((span.line, span.start_char, span.end_char), (5, 4, 9));
    }

    #[test]
    fn functions_at_the_end_of_the_file_and_alternating_with_statements() {
        let src = "A();\nvoid F() {}\nB();\nvoid G() {}\nC();\nD();\nstatic async Task<int> H<T>(T t) { return 1; }\nvoid I() => A();\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "stmt:top-level",
                "func:F",
                "stmt:top-level#2",
                "func:G",
                "stmt:top-level#3",
                "func:H",
                "func:I"
            ]
        );
        assert_eq!(range(&d, "stmt:top-level#3"), (5, 6));
        assert_eq!(range(&d, "func:H"), (7, 7));
        assert_eq!(range(&d, "func:I"), (8, 8));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn top_level_local_function_with_doc_comment_and_attribute() {
        let src = "A();\n\n/// <summary>Doc.</summary>\n[Obsolete]\nvoid F() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["stmt:top-level", "func:F"]);
        assert_eq!(range(&d, "stmt:top-level"), (1, 2));
        assert_eq!(range(&d, "func:F"), (3, 5));
    }

    #[test]
    fn modified_local_function_has_its_name_span() {
        let d = check("[Obsolete]\nstatic async Task F() {}\n");
        assert_eq!(keys(&d), ["func:F"]);
        let span = find(&d, "func:F").name_span.expect("name span");
        assert_eq!((span.line, span.start_char, span.end_char), (2, 18, 19));
    }

    #[test]
    fn same_named_functions_in_if_branches_get_hash_two() {
        let d = check("#if X\nvoid F() {}\n#else\nvoid F() {}\n#endif\n");
        assert_eq!(keys(&d), ["func:F", "func:F#2"]);
    }

    #[test]
    fn functions_and_statements_on_one_line_join_into_one_unit() {
        let d = check("void F() {} A();\nB();\n");
        assert_eq!(keys(&d), ["func:F"]);
        assert_eq!(range(&d, "func:F"), (1, 2));
        let d = check("A(); void F() {}\nB();\n");
        assert_eq!(keys(&d), ["stmt:top-level", "stmt:top-level#2"]);
        assert_eq!(range(&d, "stmt:top-level"), (1, 1));
        assert_eq!(range(&d, "stmt:top-level#2"), (2, 2));
    }

    #[test]
    fn top_level_local_functions_inside_a_top_level_if() {
        let src = "A();\n#if X\nvoid F() {}\n#else\nvoid G() {}\n#endif\nB();\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["stmt:top-level", "func:F", "func:G", "stmt:top-level#2"]
        );
        assert_eq!(range(&d, "func:F"), (2, 4));
        assert_eq!(range(&d, "func:G"), (5, 6));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn statement_after_a_type_starts_a_second_top_level_unit() {
        let src = "Foo();\nclass A {}\nBar();\n";
        let d = check(src);
        assert_eq!(keys(&d), ["stmt:top-level", "class:A", "stmt:top-level#2"]);
    }

    #[test]
    fn statements_inside_a_top_level_if_are_top_level_statements() {
        let src = "using System;\n#if X\nConsole.WriteLine(1);\n#endif\nFoo();\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "stmt:top-level"]);
        assert_eq!(range(&d, "stmt:top-level"), (2, 5));
    }

    #[test]
    fn top_level_statements_only_file() {
        let d = check("Console.WriteLine(1);\n");
        assert_eq!(keys(&d), ["stmt:top-level"]);
    }

    // --- boundaries ---

    #[test]
    fn blank_lines_belong_to_the_previous_unit_and_comments_to_the_next() {
        let src = "class A {}\n\n// about B\nclass B {}\n";
        let d = check(src);
        assert_eq!(range(&d, "class:A"), (1, 2));
        assert_eq!(range(&d, "class:B"), (3, 4));
    }

    #[test]
    fn crlf_blank_lines_count_as_blank() {
        let src = "class A {}\r\n\r\nclass B {}\r\n";
        let d = check(src);
        assert_eq!(range(&d, "class:A"), (1, 2));
    }

    #[test]
    fn same_line_units_join() {
        let src = "class A {} class B {}\nclass C {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "class:C"]);
    }

    #[test]
    fn last_unit_extends_to_the_end_of_the_file() {
        let src = "class A {}\n// trailing\n";
        let d = check(src);
        assert_eq!(range(&d, "class:A"), (1, 2));
    }

    // --- syntax errors ---

    /// The `(kind, line)` of every ERROR / MISSING node in `src`'s tree.
    fn error_nodes(src: &str) -> Vec<(String, usize)> {
        fn walk(n: Node, out: &mut Vec<(String, usize)>) {
            if n.is_error() || n.is_missing() {
                out.push((n.kind().to_string(), n.start_position().row + 1));
            }
            let mut c = n.walk();
            for ch in n.children(&mut c) {
                walk(ch, out);
            }
        }
        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .expect("parse");
        let mut out = Vec::new();
        walk(tree.root_node(), &mut out);
        out
    }

    #[test]
    fn a_query_expression_the_grammar_cannot_read_keeps_the_split() {
        // A `join` chain is misread; the ERROR sits inside the method body.
        let src = "class A\n{\n    public virtual void F()\n    {\n        var results\n            = (from _ in context.V\n               join _f in context.M on _.Id equals _f.Id\n               join __ in context.V on _f.Id equals __.Id\n               select _).ToList();\n    }\n\n    public void G() {}\n}\n";
        assert!(
            !error_nodes(src).is_empty(),
            "the fixture must contain an error"
        );
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F", "method:A.G"]);
        assert_eq!(range(&d, "method:A.F"), (3, 11));
    }

    #[test]
    fn async_as_an_identifier_in_an_argument_keeps_the_split() {
        // `async` used as a parameter name (efcore's `bool async`) is a known gap.
        let src = "class A\n{\n    public override async Task F(bool async)\n        => Assert.Equal(\n            X,\n            (await Assert.ThrowsAsync<E>(() => base.F(async)))\n            .Message);\n\n    public override async Task G(bool async)\n        => Assert.Equal(1, 2);\n}\n";
        assert!(
            !error_nodes(src).is_empty(),
            "the fixture must contain an error"
        );
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F", "method:A.G"]);
        assert_eq!(range(&d, "method:A.F"), (3, 8));
    }

    #[test]
    fn an_error_in_a_call_argument_is_tolerated() {
        let src = "class A\n{\n    void F()\n    {\n        var x = Foo(async);\n        Bar();\n    }\n\n    void G() {}\n}\n";
        assert!(
            !error_nodes(src).is_empty(),
            "the fixture must contain an error"
        );
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.F", "method:A.G"]);
    }

    #[test]
    fn an_error_swallowing_a_later_declaration_is_a_parse_error() {
        // The same misread query, but the ERROR now covers a line that starts
        // a declaration: whatever the grammar took as part of the expression
        // could be a method that would then fold into this unit.
        let src = "class A\n{\n    public virtual void F()\n    {\n        var results\n            = (from _ in context.V\n               join _f in context.M on _.Id equals _f.Id\n               public void Q() {}\n               select _).ToList();\n    }\n\n    public void G() {}\n}\n";
        let errs = error_nodes(src);
        assert!(!errs.is_empty(), "the fixture must contain an error");
        assert!(is_parse_error(src));
    }

    #[test]
    fn errors_outside_bodies_degrade_to_parse_error() {
        assert!(is_parse_error("class A {\n    void F( {\n}\n"));
        assert!(is_parse_error("class {\n}\n"));
        assert!(is_parse_error("namespace ;\nclass A {}\n"));
        assert!(is_parse_error("class A\n{\n    $$$ int x;\n}\n"));
        // A field initializer is not a tolerated body.
        assert!(is_parse_error(
            "class A\n{\n    int x = async;\n\n    void G() {}\n}\n"
        ));
        // `#if` branches that open a brace each leave the body unbalanced.
        assert!(is_parse_error(
            "class A\n{\n    void F()\n    {\n#if X\n        if (a) {\n#else\n        if (b) {\n#endif\n            Foo();\n        }\n    }\n\n    void G() {}\n}\n"
        ));
        // `async` as an identifier in an `if` condition or an expression body.
        assert!(is_parse_error(
            "class A\n{\n    int F() => Foo(async);\n\n    void G() {}\n}\n"
        ));
    }

    #[test]
    fn invalid_utf8_and_nul_are_parse_errors() {
        assert!(CSharpLanguage.decls(b"class A {}\n\xff").is_err());
        assert!(CSharpLanguage.decls(b"class A {}\n\0").is_err());
        assert!(matches!(
            outline("A.cs", b"class A {\n"),
            Outline::ParseError
        ));
    }

    #[test]
    fn starts_with_declaration_recognizes_declaration_lines() {
        for yes in [
            "class A",
            "  public sealed class A : B",
            "  [Fact] public void F() {",
            "struct S",
            "record R(int x)",
            "record struct R(int x)",
            "public record class R",
            "interface I",
            "enum E",
            "delegate void D(int x);",
            "namespace N",
            "  event EventHandler E;",
            "public void F()",
            "void F()",
            "static void F<T>(T t)",
            "public static async Task<int> RunAsync(",
            "private Dictionary<string, List<int>> Get(",
            "int[] F()",
            "(int a, int b) F()",
            "int? F()",
            "public static implicit operator int(C c)",
            "public static C operator +(C a, C b)",
            "public Foo(int x)",
            "internal Foo()",
            "~Foo()",
            "[Attr]\tpublic int P",
            "public int P { get; set; }",
            "private readonly int _x;",
            "public new void F()",
            "void IDisposable.Dispose() {}",
            "int IFoo<int>.Get() => 1;",
            "async Task IAsyncDisposable.DisposeAsync()",
            "static Foo() {}",
            "int this[int i] => i;",
            "int IFoo.this[int i] => i;",
            "string Name {",
            "public Dictionary<string, int> Map {",
        ] {
            assert!(
                starts_with_declaration(yes),
                "should be a declaration: {yes:?}"
            );
        }
        for no in [
            "",
            "   }",
            "x = Foo(y);",
            "Foo(y);",
            "return Foo(y);",
            "return await Foo(y);",
            "await Foo(y);",
            "throw new Foo(y);",
            "var x = new Foo(y);",
            "new Foo(y);",
            "yield return Foo(y);",
            "else Foo(y);",
            "if (x) Foo(y);",
            "foreach (var x in y)",
            "using (var x = Foo(y))",
            "int x = 3;",
            "const int x = 3;",
            "Foo.Bar(baz);",
            "x => Foo(x),",
            "async () => await Foo(y),",
            "delegate (int x) { return x; },",
            "class",
            "// class A",
            "select Foo(x)",
            "where Foo(x)",
            "orderby Foo(x)",
            "group Foo(x) by y",
            "join b in c on a equals Foo(d)",
            "from x in Foo(y)",
            "let y = Foo(x)",
            "x switch {",
            "value with {",
            "new Foo {",
            "get {",
            "(int) Math.Round(x);",
            "(Foo) Bar.Create(x)",
            "(int) Round(x);",
            // A known miss: an expression-bodied property without modifiers
            // also reads like a switch expression arm.
            "int P => 1;",
        ] {
            assert!(
                !starts_with_declaration(no),
                "should not be a declaration: {no:?}"
            );
        }
    }

    #[test]
    fn skip_type_reads_qualified_generic_tuple_and_array_types() {
        assert_eq!(skip_type("int x"), Some(" x"));
        assert_eq!(skip_type("A.B<C, D<E>>[] x"), Some(" x"));
        assert_eq!(skip_type("global::A.B? x"), Some(" x"));
        assert_eq!(skip_type("(int a, string b) x"), Some(" x"));
        assert_eq!(skip_type("int*[,] x"), Some(" x"));
        assert_eq!(skip_type("= x"), None);
    }

    // --- deep trees ---

    /// Runs `outline` on a thread with a 2 MB stack (tokio's blocking
    /// threads have 2 MiB): a walk that recurses once per tree level dies
    /// there on a tree tens of thousands of levels deep.
    fn outline_on_small_stack(src: String) -> Outline {
        std::thread::Builder::new()
            .stack_size(2 << 20)
            .spawn(move || outline("Deep.cs", src.as_bytes()))
            .unwrap()
            .join()
            .expect("outline must not overflow the stack or panic")
    }

    fn outline_is_parse_error(o: &Outline) -> bool {
        matches!(o, Outline::ParseError)
    }

    #[test]
    fn very_deep_broken_trees_do_not_overflow_the_stack() {
        let n = 50_000;
        // Nested blocks with a syntax error in the middle.
        let _ = outline_on_small_stack(format!(
            "class A {{ void F() {{ {} var x = ; {} }} }}",
            "{".repeat(n),
            "}".repeat(n)
        ));
        // A long `#elif` chain.
        let _ = outline_on_small_stack(format!(
            "#if A\n{}#endif\nclass D {{}}\n",
            "#elif B\nclass C {{}}\n".repeat(n)
        ));
        // Deeply nested tuple type in a signature.
        let _ = outline_on_small_stack(format!(
            "class A {{ void F({}int{} p) {{}} }}",
            "(".repeat(n),
            ", int)".repeat(n)
        ));
        // A valid but absurd chain. A regression check: it already passed
        // before the walks became iterative.
        let _ = outline_on_small_stack(format!(
            "class A {{ int x = 1{}; void F() {{}} }}",
            " + 1".repeat(n)
        ));
    }

    #[test]
    fn deep_declaration_nesting_is_a_parse_error_without_overflow() {
        let n = 50_000;
        for src in [
            format!("{}{}", "class A { ".repeat(n), "}".repeat(n)),
            format!("{}{}", "namespace A { ".repeat(n), "}".repeat(n)),
            format!(
                "{}class C {{}}\n{}",
                "#if A\n".repeat(n),
                "#endif\n".repeat(n)
            ),
        ] {
            assert!(outline_is_parse_error(&outline_on_small_stack(src)));
        }
    }

    #[test]
    fn nesting_limit_boundary() {
        // The top-level list is level 0; a list at level 100 is an error.
        let classes = |k: usize| format!("{}{}", "class A { ".repeat(k), "}".repeat(k));
        assert!(!outline_is_parse_error(&outline(
            "a.cs",
            classes(99).as_bytes()
        )));
        assert!(outline_is_parse_error(&outline(
            "a.cs",
            classes(100).as_bytes()
        )));
        let namespaces = |k: usize| {
            format!(
                "{}delegate void D();\n{}",
                "namespace A { ".repeat(k),
                "}".repeat(k)
            )
        };
        assert!(!outline_is_parse_error(&outline(
            "a.cs",
            namespaces(99).as_bytes()
        )));
        assert!(outline_is_parse_error(&outline(
            "a.cs",
            namespaces(100).as_bytes()
        )));
        let ifs = |k: usize| {
            format!(
                "{}delegate void D();\n{}",
                "#if A\n".repeat(k),
                "#endif\n".repeat(k)
            )
        };
        assert!(!outline_is_parse_error(&outline(
            "a.cs",
            ifs(99).as_bytes()
        )));
        assert!(outline_is_parse_error(&outline(
            "a.cs",
            ifs(100).as_bytes()
        )));
    }

    #[test]
    fn type_text_keeps_source_order_in_nested_tuples() {
        let d = decls(
            "class A {\n void F((int a, (string, List<int>[]) b) p) {}\n void F(int x) {}\n}\n",
        );
        assert!(
            d.iter()
                .any(|d| d.key == "method:A.F((int,(string,List<int>[])))")
        );
    }
}
