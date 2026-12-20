//! Swift declaration extraction via `tree-sitter-swift` (docs/design.md §4,
//! "Swift", Issue #246).
//!
//! `.swift` (case-sensitive, like every other extension — see
//! [`crate::is_swift_path`]).
//!
//! ## Unit boundaries
//!
//! Units come from `source_file`'s own top-level nodes, and the only nodes
//! this module ever steps *into* are types: `class_declaration` — which in
//! this grammar covers `class`, `struct`, `enum`, `actor` *and*
//! `extension`, told apart by its `declaration_kind` field — splits into a
//! head unit plus one unit per member unit ([`build_type_units`]), the same
//! head/member shape [`typescript`](crate::typescript) uses for a class and
//! [`rust`](crate::rust) for an impl: the head runs from the type's first
//! line through the last non-unit member (a stored property, an enum
//! `case`, a nested `typealias`, ...) before the first member unit, or the
//! body's opening `{` if there's none; the last member unit owns the
//! type's closing `}`. A type with no member units at all is one unit.
//! Nested types split the same way, recursively, with the outer type's name
//! prefixed to every name and key inside (`struct:Outer.Inner`,
//! `method:Outer.Inner.f`) — the same reason Rust's inline `mod` does it.
//! A `protocol_declaration` is always one unit (like a Rust trait), and
//! nothing inside a function body is ever looked at.
//!
//! Member units are `function_declaration` / `init_declaration` /
//! `deinit_declaration` / `subscript_declaration` ([`DeclKind::Method`],
//! `Type.name` / `Type.init` / `Type.deinit` / `Type.subscript`), a
//! *computed* `property_declaration` ([`DeclKind::Var`], `Type.name` —
//! one with a `computed_value` field, or a `willSet`/`didSet` observer
//! block), a nested type, and a nested protocol. Everything else inside a
//! type body is "head-ish": it extends the head while it precedes the first
//! member unit, and otherwise just rides along into whichever member unit
//! follows (or the last one, if nothing follows).
//!
//! At the top level: `import`, `operator` and `precedencegroup`
//! declarations are header-ish while they precede the first unit (the
//! header ends at the last of them), and ride along into the next unit when
//! they come later. Units are `function_declaration` (`func:f`, operator
//! functions included: `func:<+>`), a type (above), `protocol_declaration`
//! (`protocol:P`), `typealias_declaration` (`type:T`),
//! `property_declaration` (`const:x` for `let`, `var:x` for `var`, named
//! after the first bound identifier), `macro_declaration` (`macro:m`), and
//! a call statement or freestanding macro invocation ([`DeclKind::Stmt`],
//! see "Statements" below). Anything else (a comment, an `if`, an
//! assignment, ...) never becomes a unit and rides along into the next one.
//!
//! ## Keys
//!
//! Modifiers (`public`, `static`, `final`, `mutating`, `convenience`,
//! attributes such as `@MainActor`, `init?`'s `?`) never reach a key — only
//! the name field is read. A member of an `extension` uses the extended
//! type's name alone, generic arguments dropped (`extension Point: P { func
//! f() }` → `method:Point.f`, `extension Array<Int>` → `method:Array.f`),
//! so moving a method between the type and one of its extensions leaves its
//! key alone; the extension's own key additionally carries its conformance
//! list and `where` clause ([`extension_name`]), each whitespace-collapsed:
//! `extension:Point: CustomStringConvertible`.
//!
//! **Overloads**: a function/method key is just its name, unless two or
//! more units end up with the same key — then every one of them gets its
//! argument labels appended (`method:View.init(x:)`, `method:View.init(_:)`,
//! `func:f()`), see [`apply_overload_labels`]. Whatever still collides after
//! that is left to [`dedupe_keys`](crate::dedupe_keys)'s `#2`. `name` never
//! carries the labels.
//!
//! ## Conditional compilation
//!
//! `#if` / `#elseif` / `#else` / `#endif` are flat `directive` siblings of
//! the declarations they guard. `#if` behaves like a comment (it rides along
//! into the next unit); `#elseif` / `#else` / `#endif` instead attach to the
//! *previous* unit (its syntactic end is pushed down to cover them), so an
//! `#endif` never ends up at the top of an unrelated next unit. Before a
//! scope's first unit, they're header-ish (so `#if canImport(UIKit)` /
//! `import UIKit` / `#endif` stays whole in the header).
//!
//! ## Syntax errors
//!
//! `tree-sitter-swift` fails on some newer syntax. Unlike every other
//! language here, an `ERROR`/`MISSING` node doesn't degrade the file as
//! long as each one sits inside a body — `function_body`,
//! `computed_property`, `statements`, `lambda_literal`, `call_suffix` or
//! `value_arguments` ([`errors_confined_to_bodies`]): a unit's boundary
//! comes from its declaration node and its hash from its raw bytes, so a
//! misread body never changes the result — unless the misread runs on past
//! the end of the body: an error node whose text has, on any line after
//! its first, a line starting with a declaration ([`swallows_a_declaration`])
//! is not tolerated, since the declaration it swallowed would silently fold
//! into this unit. Any other error position is a [`ParseError`]. The one
//! exception is the empty `ERROR` the grammar puts in front of a `#if` that
//! opens a type or protocol body ([`is_empty_error_before_directive`]).
//!
//! ## Statements
//!
//! A top-level `call_expression` (optionally wrapped in `try` / `await`)
//! or `macro_invocation` is a [`DeclKind::Stmt`]. Its callee is the call's
//! own identifier or dotted path (whitespace stripped); for a chained call
//! (`make()()`, `A().b()`) it's the innermost call's. A callee that isn't an
//! identifier or path (a closure, an implicit member `.foo()`) isn't a unit.
//! A macro's callee is `#Name`. The first argument is folded in when it's a
//! plain (non-interpolated, single-line, non-empty) string literal or an
//! identifier/path: `print("x")` → name `print "x"`, key `stmt:print:x`;
//! `#Preview("Dark") { }` → `#Preview "Dark"`, `stmt:#Preview:Dark`.
//!
//! ## Same-line join
//!
//! A unit starting on the line the previous one syntactically ends on folds
//! into it ([`partition::merge_same_line`]), as for TypeScript and Rust.
use std::cell::RefCell;
use std::collections::HashMap;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, RawUnit, UnitSpec, clamp_header_end, collapse_ws, end_line, field,
    find_child_kind, first_descendant_of_kinds, maybe_span, merge_same_line, start_line,
    strip_whitespace, text,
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
        .set_language(&tree_sitter_swift::LANGUAGE.into())
        .expect("tree-sitter-swift grammar failed to load");
    parser
}

/// Rules for [`member_span`](crate::member_span): member declaration kinds
/// and the kinds the ancestor walk must not climb out of.
const MEMBERS: crate::member::MemberTable = crate::member::MemberTable {
    kinds: &[
        "property_declaration",
        "function_declaration",
        "protocol_function_declaration",
        "protocol_property_declaration",
        "init_declaration",
        "subscript_declaration",
        "enum_entry",
        "class_declaration",
        "protocol_declaration",
        "typealias_declaration",
        "associatedtype_declaration",
    ],
    stops: &[
        "parameter",
        "function_body",
        "lambda_literal",
        "computed_property",
        "willset_didset_block",
        "type_parameters",
    ],
    tolerate_errors: Some(member_errors_tolerated),
    anchor: crate::member::same_node,
    hoisted_comment_lists: &[],
    end_line: crate::member::node_end_line,
    stop_edge: crate::member::no_stop_edge,
};

/// [`MemberTable::tolerate_errors`](crate::member::MemberTable::tolerate_errors)
/// for Swift: the same tolerance as [`SwiftLanguage::decls`](crate::Language::decls).
fn member_errors_tolerated(root: Node, src: &[u8]) -> bool {
    root.kind() == "source_file" && errors_confined_to_bodies(root, src)
}

/// Rules for [`type_span`](crate::type_span): `class_declaration` covers
/// class / struct / enum / actor / extension in this grammar (an extension's
/// name is a `user_type` and is accepted too, harmlessly: resolving a type's
/// name never lands on an extension). Errors are tolerated as in
/// [`MEMBERS`].
const TYPES: crate::type_decl::TypeTable = crate::type_decl::TypeTable {
    kinds: &["class_declaration", "protocol_declaration"],
    name: crate::type_decl::name_field,
    tolerate_errors: Some(member_errors_tolerated),
    end_line: crate::partition::end_line,
};

/// [`crate::Language`] implementation for Swift, backed by
/// `tree-sitter-swift`.
pub struct SwiftLanguage;

impl crate::Language for SwiftLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_swift::LANGUAGE.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        partition::validate_text(src)?;

        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .ok_or(ParseError)?;
        let root = tree.root_node();
        if root.kind() != "source_file" || !errors_confined_to_bodies(root, src) {
            return Err(ParseError);
        }

        let mut cursor = root.walk();
        let children: Vec<Node> = root.named_children(&mut cursor).collect();
        let (header_end, raw_units) = classify_scope(&children, src, &Scope::Top, 0)?;

        let mut raw_units = merge_same_line(raw_units);
        apply_overload_labels(&mut raw_units);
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
            swift_call_name,
        )
    }
}

/// The identifier naming what a Swift call makes (docs/design.md §72):
/// `f` of `f()` / `foo { }` / `foo?()`, `b` of `a.b()` / `a?.b()` /
/// `self.f()` / `super.init(x)`, `init` of `.init(x)` (an implicit member
/// expression, a `prefix_expression`), `f` of `!f()` / `-f()` / `foo!()` /
/// `a + f()` / `try a + f()` (the callee is the rightmost operand of the
/// operators the grammar binds tighter than the call), the last type name of a
/// `constructor_expression` (`Foo<Int>(x)`, `A.B<T>()`) and the name of a
/// `macro_invocation`. A subscript (`a[0]`, whose `value_arguments` open with
/// `[`), a tuple index, an array or dictionary type's initializer, and callees
/// of any other shape (closures, parentheses, `make()()`'s outer call, `self`)
/// are not named. The callee is walked down to its rightmost operand in a loop,
/// one tree level per step, never by recursion: trees can be tens of
/// thousands deep (#414).
fn swift_call_name(node: Node) -> Option<Node> {
    match node.kind() {
        "call_expression" => {
            let callee = node.named_child(0)?;
            let suffix = node
                .named_children(&mut node.walk())
                .find(|c| c.kind() == "call_suffix")?;
            let args = suffix
                .named_children(&mut suffix.walk())
                .find(|c| c.kind() == "value_arguments");
            if args.is_some_and(|a| a.child(0).is_some_and(|c| c.kind() == "[")) {
                return None;
            }
            // A postfix call binds more weakly than the operators in this
            // grammar (`a() + b()` is a call of `a() + b`), so walk down to
            // the rightmost operand, one tree level per step (no recursion,
            // #414).
            let mut callee = callee;
            loop {
                match callee.kind() {
                    "simple_identifier" => return Some(callee),
                    "navigation_expression" => {
                        let name = callee
                            .child_by_field_name("suffix")?
                            .child_by_field_name("suffix")?;
                        return (name.kind() == "simple_identifier").then_some(name);
                    }
                    "prefix_expression" => callee = callee.child_by_field_name("target")?,
                    "try_expression" | "await_expression" => {
                        callee = callee.child_by_field_name("expr")?;
                    }
                    "postfix_expression" => {
                        if callee.child_by_field_name("operation")?.kind() != "bang" {
                            return None;
                        }
                        callee = callee.child_by_field_name("target")?;
                    }
                    _ => callee = callee.child_by_field_name("rhs")?,
                }
            }
        }
        "constructor_expression" => {
            let ty = node.child_by_field_name("constructed_type")?;
            if ty.kind() != "user_type" {
                return None;
            }
            ty.named_children(&mut ty.walk())
                .filter(|c| c.kind() == "type_identifier")
                .last()
        }
        "macro_invocation" => node
            .named_children(&mut node.walk())
            .find(|c| c.kind() == "simple_identifier"),
        _ => None,
    }
}

/// The node kinds inside which an `ERROR`/`MISSING` node is tolerated —
/// see this module's doc ("Syntax errors").
const BODY_KINDS: &[&str] = &[
    "function_body",
    "computed_property",
    "statements",
    "lambda_literal",
    "call_suffix",
    "value_arguments",
];

/// Whether every `ERROR`/`MISSING` node under `node` is tolerated: inside
/// one of the [`BODY_KINDS`] without swallowing a declaration
/// ([`swallows_a_declaration`]), or an [`is_empty_error_before_directive`].
/// Subtrees without any error are skipped without being walked.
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
            let ok = if in_body {
                !swallows_a_declaration(node, src)
            } else {
                is_empty_error_before_directive(node)
            };
            if !ok {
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

/// Keywords that start a declaration once attributes and modifiers are
/// skipped (`class` also covers `class func`).
const DECL_KEYWORDS: &[&str] = &[
    "func",
    "init",
    "deinit",
    "subscript",
    "var",
    "let",
    "struct",
    "class",
    "enum",
    "actor",
    "extension",
    "protocol",
    "typealias",
    "associatedtype",
    "import",
    "operator",
    "precedencegroup",
    "macro",
];

/// Declaration modifiers skipped before looking for a [`DECL_KEYWORDS`]
/// word (an access modifier's `(set)` is skipped with it).
const DECL_MODIFIERS: &[&str] = &[
    "public",
    "private",
    "fileprivate",
    "internal",
    "package",
    "open",
    "static",
    "final",
    "override",
    "mutating",
    "nonmutating",
    "convenience",
    "required",
    "lazy",
    "weak",
    "unowned",
    "nonisolated",
    "isolated",
    "dynamic",
    "optional",
    "indirect",
    "infix",
    "prefix",
    "postfix",
    "distributed",
    "consuming",
    "borrowing",
];

/// Whether an error node inside a body covers text in which a line after
/// its first starts with a declaration (attributes and modifiers skipped,
/// then a [`DECL_KEYWORDS`] word) — the grammar misread something and kept
/// going past the end of the body, so the boundaries after it can't be
/// trusted (a later method would be swallowed into this unit).
fn swallows_a_declaration(node: Node, src: &[u8]) -> bool {
    let Ok(t) = node.utf8_text(src) else {
        return true;
    };
    t.lines().skip(1).any(starts_with_declaration)
}

fn starts_with_declaration(line: &str) -> bool {
    let mut rest = line.trim_start();
    loop {
        if let Some(after_at) = rest.strip_prefix('@') {
            // `@Attr`, `@Attr(...)`, `@Mod.Attr<T>(...)`.
            let name_len = after_at
                .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.' | '<' | '>')))
                .unwrap_or(after_at.len());
            rest = skip_parens(&after_at[name_len..]).trim_start();
            continue;
        }
        let word_len = rest
            .find(|c: char| !(c.is_alphanumeric() || c == '_'))
            .unwrap_or(rest.len());
        let word = &rest[..word_len];
        if DECL_MODIFIERS.contains(&word) {
            rest = skip_parens(&rest[word_len..]).trim_start();
            continue;
        }
        return DECL_KEYWORDS.contains(&word)
            && rest[word_len..]
                .chars()
                .next()
                .is_none_or(|c| c.is_whitespace() || matches!(c, '(' | '<' | '?' | '!' | '{'));
    }
}

/// `s` past a leading balanced `( ... )` (after optional spaces), or `s`
/// unchanged if it doesn't start with one.
fn skip_parens(s: &str) -> &str {
    let t = s.trim_start();
    if !t.starts_with('(') {
        return s;
    }
    let mut depth = 0usize;
    for (i, c) in t.char_indices() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return &t[i + 1..];
                }
            }
            _ => {}
        }
    }
    ""
}

/// `tree-sitter-swift` puts an empty `ERROR` node (zero bytes, no children)
/// in front of a `#if` that is the first member of a type or protocol body
/// (`struct S {\n#if DEBUG ...`). It consumes nothing and the directive and
/// members after it parse normally, so it can't move any boundary; it is
/// tolerated like an error inside a body — only there, directly in a
/// `class_body` / `enum_class_body` / `protocol_body`.
fn is_empty_error_before_directive(node: Node) -> bool {
    node.is_error()
        && node.start_byte() == node.end_byte()
        && node.child_count() == 0
        && node.next_sibling().is_some_and(|n| n.kind() == "directive")
        && node
            .parent()
            .is_some_and(|p| matches!(p.kind(), "class_body" | "enum_class_body" | "protocol_body"))
}

/// The classification recurses once per nesting level of the *declarations*
/// (a type in a type), which is a handful in real code. Anything deeper is
/// not a file worth splitting (and would eat the stack), so it is a
/// [`ParseError`] (the same limit as the C++ splitter). Walks over the tree
/// that can follow an arbitrarily deep *broken* tree are iterative instead
/// (docs/design.md, "構文木のたどり方（スタック）", #414).
/// The top-level list of siblings is level 0.
const MAX_NESTING: usize = 100;

/// Where a list of sibling nodes sits: the file's top level, or a type's
/// body (whose members are named `<prefix><name>`, `prefix` being e.g.
/// `Box.` or `Outer.Inner.`).
enum Scope {
    Top,
    Type { prefix: String },
}

impl Scope {
    /// The prefix for a nested type's own name (`Outer.` for a type inside
    /// `Outer`; empty at the top level).
    fn prefix(&self) -> &str {
        match self {
            Scope::Top => "",
            Scope::Type { prefix } => prefix,
        }
    }
}

/// A sibling node, classified but not yet resolved against its position
/// relative to the scope's first unit.
enum Item<'a> {
    /// Extends the header/head while it precedes the first unit; rides
    /// along into the next unit afterwards (an `import` at the top level,
    /// a stored property or enum `case` in a type body).
    HeaderIsh(Node<'a>),
    /// `#elseif` / `#else` / `#endif`: header-ish before the first unit,
    /// otherwise attached to the previous unit.
    Closer(Node<'a>),
    /// A comment, an `#if`, or anything else that simply rides along into
    /// the next unit.
    Skip,
    /// One or more units (more than one only for a split type).
    Units(Vec<RawUnit>),
}

fn classify_item<'a>(
    node: Node<'a>,
    src: &[u8],
    scope: &Scope,
    depth: usize,
) -> Result<Item<'a>, ParseError> {
    match node.kind() {
        // `ERROR` here can only be the tolerated empty one before a `#if`
        // (see `is_empty_error_before_directive`); it must not extend a head.
        "comment" | "multiline_comment" | "ERROR" => Ok(Item::Skip),
        "directive" => Ok(if text(node, src)?.starts_with("#if") {
            Item::Skip
        } else {
            Item::Closer(node)
        }),
        "class_declaration" => Ok(Item::Units(build_type_units(
            node,
            scope.prefix(),
            src,
            depth,
        )?)),
        "protocol_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = format!("{}{}", scope.prefix(), text(name_node, src)?);
            let key = format!("protocol:{name}");
            Ok(Item::Units(vec![RawUnit::simple(
                DeclKind::Protocol,
                name,
                key,
                maybe_span(name_node, src),
                node,
            )]))
        }
        _ => match scope {
            Scope::Top => classify_top_item(node, src),
            Scope::Type { prefix } => classify_member(node, prefix, src),
        },
    }
}

fn classify_top_item<'a>(node: Node<'a>, src: &[u8]) -> Result<Item<'a>, ParseError> {
    match node.kind() {
        "import_declaration" | "operator_declaration" | "precedence_group_declaration" => {
            Ok(Item::HeaderIsh(node))
        }
        "function_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let key = format!("func:{name}");
            let mut unit =
                RawUnit::simple(DeclKind::Func, name, key, maybe_span(name_node, src), node);
            unit.overload_suffix = Some(argument_labels(node, src)?);
            Ok(Item::Units(vec![unit]))
        }
        "typealias_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let key = format!("type:{name}");
            Ok(Item::Units(vec![RawUnit::simple(
                DeclKind::Type,
                name,
                key,
                maybe_span(name_node, src),
                node,
            )]))
        }
        "property_declaration" => {
            let is_let = find_child_kind(node, "value_binding_pattern")
                .and_then(|p| field(p, "mutability"))
                .is_some_and(|m| m.kind() == "let");
            let (kind, key_kind) = if is_let {
                (DeclKind::Const, "const")
            } else {
                (DeclKind::Var, "var")
            };
            // `let _ = setup()`, `let (_, _) = ...`: nothing is bound, so
            // there's no name to key by — ride along like a statement.
            let Some(name_node) = property_name(node) else {
                return Ok(Item::Skip);
            };
            let name = text(name_node, src)?;
            let key = format!("{key_kind}:{name}");
            Ok(Item::Units(vec![RawUnit::simple(
                kind,
                name,
                key,
                maybe_span(name_node, src),
                node,
            )]))
        }
        "macro_declaration" => {
            let name_node = find_child_kind(node, "simple_identifier").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let key = format!("macro:{name}");
            Ok(Item::Units(vec![RawUnit::simple(
                DeclKind::Macro,
                name,
                key,
                maybe_span(name_node, src),
                node,
            )]))
        }
        "call_expression" | "try_expression" | "await_expression" | "macro_invocation" => {
            Ok(match stmt_unit(node, src)? {
                Some(unit) => Item::Units(vec![unit]),
                None => Item::Skip,
            })
        }
        _ => Ok(Item::Skip),
    }
}

fn classify_member<'a>(node: Node<'a>, prefix: &str, src: &[u8]) -> Result<Item<'a>, ParseError> {
    let method = |name_node: Node, base: &str| -> Result<Item<'a>, ParseError> {
        let name = format!("{prefix}{base}");
        let key = format!("method:{name}");
        let mut unit = RawUnit::simple(
            DeclKind::Method,
            name,
            key,
            maybe_span(name_node, src),
            node,
        );
        unit.overload_suffix = Some(argument_labels(node, src)?);
        Ok(Item::Units(vec![unit]))
    };
    match node.kind() {
        "function_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            method(name_node, &text(name_node, src)?)
        }
        "init_declaration" => method(field(node, "name").ok_or(ParseError)?, "init"),
        "deinit_declaration" => {
            method(find_child_kind(node, "deinit").ok_or(ParseError)?, "deinit")
        }
        "subscript_declaration" => method(
            find_child_kind(node, "subscript").ok_or(ParseError)?,
            "subscript",
        ),
        "property_declaration" if is_computed(node) => {
            let Some(name_node) = property_name(node) else {
                return Ok(Item::HeaderIsh(node));
            };
            let name = format!("{prefix}{}", text(name_node, src)?);
            let key = format!("var:{name}");
            Ok(Item::Units(vec![RawUnit::simple(
                DeclKind::Var,
                name,
                key,
                maybe_span(name_node, src),
                node,
            )]))
        }
        // A stored property, an enum `case`, a nested `typealias`, an
        // associated type, a freestanding macro, ...
        _ => Ok(Item::HeaderIsh(node)),
    }
}

/// Classifies a flat list of siblings (`source_file`'s children, or a type
/// body's) into a header/head end candidate plus the scope's flattened
/// units. The candidate is the end of the last header-ish/closer item
/// before the first unit, clamped to end before that unit's own line
/// ([`clamp_header_end`]).
fn classify_scope(
    nodes: &[Node],
    src: &[u8],
    scope: &Scope,
    depth: usize,
) -> Result<(Option<u32>, Vec<RawUnit>), ParseError> {
    if depth >= MAX_NESTING {
        return Err(ParseError);
    }
    let mut header_end_candidate: Option<u32> = None;
    let mut raw_units: Vec<RawUnit> = Vec::new();
    for &node in nodes {
        match classify_item(node, src, scope, depth)? {
            Item::Units(units) => raw_units.extend(units),
            Item::HeaderIsh(n) if raw_units.is_empty() => {
                header_end_candidate = Some(end_line(n));
            }
            Item::Closer(n) => match raw_units.last_mut() {
                None => header_end_candidate = Some(end_line(n)),
                Some(prev) => prev.syntactic_end = prev.syntactic_end.max(end_line(n)),
            },
            Item::HeaderIsh(_) | Item::Skip => {}
        }
    }
    let header_end = match raw_units.first() {
        Some(first) => header_end_candidate.and_then(|end| clamp_header_end(end, first.start_line)),
        None => header_end_candidate,
    };
    Ok((header_end, raw_units))
}

/// Splits a `class_declaration` (class / struct / enum / actor / extension)
/// into its head plus member units — see this module's doc. `prefix` is
/// the enclosing type's name plus `.` (empty at the top level).
fn build_type_units(
    node: Node,
    prefix: &str,
    src: &[u8],
    depth: usize,
) -> Result<Vec<RawUnit>, ParseError> {
    let kind_node = field(node, "declaration_kind").ok_or(ParseError)?;
    let name_node = field(node, "name").ok_or(ParseError)?;
    let (kind, key_kind) = match kind_node.kind() {
        "class" => (DeclKind::Class, "class"),
        "struct" => (DeclKind::Struct, "struct"),
        "enum" => (DeclKind::Enum, "enum"),
        "actor" => (DeclKind::Actor, "actor"),
        "extension" => (DeclKind::Extension, "extension"),
        _ => return Err(ParseError),
    };
    // Members key by the type's name alone, generic arguments dropped
    // (`extension Array<Int>` → `Array.f`), so they match the type's own
    // body; the extension's own name/key keeps them (`extension_name`).
    let type_name = format!(
        "{prefix}{}",
        strip_generic_args(&collapse_ws(&text(name_node, src)?))
    );
    let name = if kind == DeclKind::Extension {
        format!("{prefix}{}", extension_name(node, name_node, src)?)
    } else {
        type_name.clone()
    };
    let key = format!("{key_kind}:{name}");
    let name_span = maybe_span(name_node, src);

    let body = field(node, "body").ok_or(ParseError)?;
    let opening_brace_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;
    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();

    let inner = Scope::Type {
        prefix: format!("{type_name}."),
    };
    let (head_end_candidate, mut inner_units) = classify_scope(&members, src, &inner, depth + 1)?;

    let mut head = RawUnit {
        kind,
        name,
        key,
        name_span,
        start_line: start_line(node),
        syntactic_end: end_line(node),
        overload_suffix: None,
    };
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

/// An extension's name: the extended type, then `: ` and its conformance
/// list, then its `where` clause — each piece whitespace-collapsed, built
/// from the nodes themselves (not a byte span) so a comment in between
/// never gets in.
fn extension_name(node: Node, name_node: Node, src: &[u8]) -> Result<String, ParseError> {
    let mut name = collapse_ws(&text(name_node, src)?);
    let mut cursor = node.walk();
    let mut specs = Vec::new();
    let mut constraints = None;
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "inheritance_specifier" => specs.push(collapse_ws(&text(child, src)?)),
            "type_constraints" => constraints = Some(collapse_ws(&text(child, src)?)),
            _ => {}
        }
    }
    if !specs.is_empty() {
        name.push_str(": ");
        name.push_str(&specs.join(", "));
    }
    if let Some(c) = constraints {
        name.push(' ');
        name.push_str(&c);
    }
    Ok(name)
}

/// `s` without any `<...>` generic argument list (nested ones included):
/// `Array<Int>` → `Array`, `Outer<T>.Inner` → `Outer.Inner`. The `>` of a
/// function type's `->` inside the arguments doesn't close them. Sugar such
/// as `[Int]` has no `<...>` and is left as written.
fn strip_generic_args(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0usize;
    let mut prev = '\0';
    for c in s.chars() {
        match c {
            '<' => depth += 1,
            '>' if prev != '-' && depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
        prev = c;
    }
    out
}

/// Whether a member `property_declaration` is computed: a getter/setter
/// block (`computed_value`) or a `willSet`/`didSet` observer block. A plain
/// stored property isn't a unit.
fn is_computed(node: Node) -> bool {
    field(node, "computed_value").is_some()
        || find_child_kind(node, "willset_didset_block").is_some()
}

/// The first identifier a `property_declaration` binds (`x` for `let x =
/// 1, y = 2`, `a` for `let (a, b) = ...`).
fn property_name(node: Node) -> Option<Node> {
    first_descendant_of_kinds(field(node, "name")?, &["simple_identifier"])
}

/// A function/init/subscript's argument labels in selector form: `(x:_:)`,
/// or `()` with no parameters. Each label is the parameter's external name
/// if it has one (`_ y` → `_`, `z w` → `z`), else its name (`x: Int` → `x`),
/// exactly as written.
fn argument_labels(node: Node, src: &[u8]) -> Result<String, ParseError> {
    let mut cursor = node.walk();
    let mut out = String::from("(");
    for param in node.named_children(&mut cursor) {
        if param.kind() != "parameter" {
            continue;
        }
        let label = field(param, "external_name")
            .or_else(|| field(param, "name"))
            .ok_or(ParseError)?;
        out.push_str(&text(label, src)?);
        out.push(':');
    }
    out.push(')');
    Ok(out)
}

/// Appends each function/method unit's argument labels to its key when
/// more than one unit shares that key (docs/design.md §4, "Swift",
/// overloads). Runs after the same-line join so a unit that folded into
/// its neighbor doesn't count.
fn apply_overload_labels(units: &mut [RawUnit]) {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for unit in units.iter().filter(|u| u.overload_suffix.is_some()) {
        *counts.entry(unit.key.clone()).or_insert(0) += 1;
    }
    for unit in units.iter_mut() {
        if let Some(labels) = &unit.overload_suffix
            && counts.get(&unit.key).is_some_and(|&n| n > 1)
        {
            unit.key.push_str(labels);
        }
    }
}

/// A top-level call statement or freestanding macro invocation — see this
/// module's doc ("Statements"). `None` if `node` isn't a call with an
/// identifier/path callee.
fn stmt_unit(node: Node, src: &[u8]) -> Result<Option<RawUnit>, ParseError> {
    let mut expr = node;
    while matches!(expr.kind(), "try_expression" | "await_expression") {
        match field(expr, "expr") {
            Some(inner) => expr = inner,
            None => return Ok(None),
        }
    }
    let (callee, call) = match expr.kind() {
        "macro_invocation" => {
            let id = find_child_kind(expr, "simple_identifier").ok_or(ParseError)?;
            (format!("#{}", text(id, src)?), expr)
        }
        "call_expression" => match innermost_call(expr) {
            Some((callee_node, call)) => (strip_whitespace(&text(callee_node, src)?), call),
            None => return Ok(None),
        },
        _ => return Ok(None),
    };
    let (name, key) = match first_argument(call, src)? {
        Some((key_arg, name_arg)) => (
            format!("{callee} {name_arg}"),
            format!("stmt:{callee}:{key_arg}"),
        ),
        None => (callee.clone(), format!("stmt:{callee}")),
    };
    Ok(Some(RawUnit::simple(DeclKind::Stmt, name, key, None, node)))
}

/// The callee node and the call it belongs to, for the innermost call of a
/// chain: `f(x)` → (`f`, itself); `make()()` → (`make`, `make()`);
/// `A().b()` → (`A`, `A()`). `None` if that callee isn't an identifier or
/// a dotted path of them.
fn innermost_call(call: Node) -> Option<(Node, Node)> {
    // A loop, not a recursion: `f()()…` can be tens of thousands of calls
    // deep (docs/design.md, "構文木のたどり方（スタック）", #414).
    let mut call = call;
    loop {
        let callee = call.named_child(0)?;
        match callee.kind() {
            "call_expression" => call = callee,
            "simple_identifier" => return Some((callee, call)),
            "navigation_expression" => {
                let base = navigation_base(callee);
                match base.kind() {
                    "simple_identifier" => return Some((callee, call)),
                    "call_expression" => call = base,
                    _ => return None,
                }
            }
            _ => return None,
        }
    }
}

/// The innermost `target` of a `navigation_expression` chain (`app` for
/// `app.router.start`).
fn navigation_base(mut node: Node) -> Node {
    while node.kind() == "navigation_expression" {
        match field(node, "target") {
            Some(target) => node = target,
            None => break,
        }
    }
    node
}

/// A call's first argument as `(key_part, name_part)`, when it's a plain
/// string literal (key without quotes, name with them) or an identifier /
/// dotted path of identifiers. Anything else — an interpolated, multi-line
/// or raw string, an empty string, a number, `.foo`, a closure — is `None`.
fn first_argument(call: Node, src: &[u8]) -> Result<Option<(String, String)>, ParseError> {
    let Some(suffix) = find_child_kind(call, "call_suffix") else {
        return Ok(None);
    };
    let Some(args) = find_child_kind(suffix, "value_arguments") else {
        return Ok(None);
    };
    let Some(value) = find_child_kind(args, "value_argument").and_then(|a| field(a, "value"))
    else {
        return Ok(None);
    };
    match value.kind() {
        "line_string_literal" => {
            let mut cursor = value.walk();
            let mut content = String::new();
            for child in value.named_children(&mut cursor) {
                match child.kind() {
                    "line_str_text" | "str_escaped_char" => content.push_str(&text(child, src)?),
                    _ => return Ok(None),
                }
            }
            let raw = text(value, src)?;
            if content.is_empty() || raw.contains('\n') {
                return Ok(None);
            }
            Ok(Some((content, raw)))
        }
        "simple_identifier" => {
            let t = text(value, src)?;
            Ok(Some((t.clone(), t)))
        }
        "navigation_expression" if navigation_base(value).kind() == "simple_identifier" => {
            let t = strip_whitespace(&text(value, src)?);
            Ok(Some((t.clone(), t)))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, NameSpan, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match SwiftLanguage.decls(src.as_bytes()) {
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

    // --- header ---

    #[test]
    fn empty_file_is_a_single_header() {
        let d = check("");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].key, "header");
    }

    #[test]
    fn import_only_file_is_a_single_header() {
        let src = "// Copyright\nimport Foundation\nimport SwiftUI\n";
        let d = check(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].end_line, 3);
    }

    #[test]
    fn header_runs_through_the_last_leading_import_and_its_blank_lines() {
        let src =
            "// File.swift\n\nimport Foundation\n@testable import App\n\n/// Doc\nfunc f() {}\n";
        let d = check(src);
        let h = find(&d, "header");
        assert_eq!((h.start_line, h.end_line), (1, 5));
        assert_eq!(h.name, "");
        assert_eq!(h.name_span, None);
        assert_eq!(range(&d, "func:f"), (6, 7), "the doc comment rides with f");
    }

    #[test]
    fn no_import_means_no_header_decl() {
        let d = check("func f() {}\n");
        assert_eq!(keys(&d), ["func:f"]);
    }

    #[test]
    fn leading_comment_without_import_goes_to_the_first_unit() {
        let d = check("// comment\nfunc f() {}\n");
        assert_eq!(keys(&d), ["func:f"]);
        assert_eq!(range(&d, "func:f"), (1, 2));
    }

    #[test]
    fn import_sharing_a_line_with_the_first_unit_is_clamped() {
        let src = "import A\nimport B; func f() {}\n";
        let d = check(src);
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "func:f"), (2, 2));
    }

    #[test]
    fn late_import_rides_along_into_the_next_unit() {
        let src = "func f() {}\n\nimport B\nfunc g() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        assert_eq!(range(&d, "func:g"), (3, 4));
    }

    #[test]
    fn leading_operator_declarations_are_header_ish() {
        let src = "import Foundation\ninfix operator <+>: AdditionPrecedence\nprecedencegroup P {\n    associativity: left\n}\n\nfunc <+>(a: Int, b: Int) -> Int { a + b }\n";
        let d = check(src);
        assert_eq!(range(&d, "header"), (1, 6));
        let f = find(&d, "func:<+>");
        assert_eq!(f.name, "<+>");
        assert_eq!((f.start_line, f.end_line), (7, 7));
    }

    #[test]
    fn late_operator_declaration_rides_along_with_the_next_unit() {
        let src = "func f() {}\n\ninfix operator <+>\nfunc <+>(a: Int, b: Int) -> Int { a + b }\n";
        let d = check(src);
        assert_eq!(range(&d, "func:<+>"), (3, 4));
    }

    // --- top-level units ---

    #[test]
    fn top_level_kinds_names_and_keys() {
        let src = "func f() {}\nprotocol P {\n    func m()\n}\ntypealias Handler = () -> Void\nlet x = 1, y = 2\nvar z: Int = 3\nlet (a, b) = (1, 2)\nvar computed: Int { 1 }\n";
        let d = check(src);
        let f = find(&d, "func:f");
        assert_eq!((f.kind, f.name.as_str()), (DeclKind::Func, "f"));
        let p = find(&d, "protocol:P");
        assert_eq!((p.kind, p.name.as_str()), (DeclKind::Protocol, "P"));
        assert_eq!((p.start_line, p.end_line), (2, 4));
        let t = find(&d, "type:Handler");
        assert_eq!((t.kind, t.name.as_str()), (DeclKind::Type, "Handler"));
        let x = find(&d, "const:x");
        assert_eq!((x.kind, x.name.as_str()), (DeclKind::Const, "x"));
        assert_eq!(find(&d, "var:z").kind, DeclKind::Var);
        assert_eq!(find(&d, "const:a").name, "a", "first bound identifier");
        assert_eq!(find(&d, "var:computed").kind, DeclKind::Var);
        assert_eq!(d.len(), 7, "{d:#?}");
    }

    #[test]
    fn protocol_is_one_unit_never_split() {
        let src = "protocol P {\n    var x: Int { get }\n    func a()\n    init(y: Int)\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["protocol:P"]);
    }

    #[test]
    fn name_spans_point_at_the_name() {
        let src = "func draw() {}\nstruct Point {}\nlet answer = 42\n";
        let d = check(src);
        let span = |key| find(&d, key).name_span.unwrap();
        assert_eq!(
            span("func:draw"),
            NameSpan {
                line: 1,
                start_char: 5,
                end_char: 9
            }
        );
        assert_eq!(
            span("struct:Point"),
            NameSpan {
                line: 2,
                start_char: 7,
                end_char: 12
            }
        );
        assert_eq!(
            span("const:answer"),
            NameSpan {
                line: 3,
                start_char: 4,
                end_char: 10
            }
        );
    }

    #[test]
    fn modifiers_and_attributes_do_not_affect_keys() {
        let a = check("func f() {}\nstruct S {\n    func m() {}\n}\n");
        let b = check(
            "@MainActor public func f() {}\n@frozen public struct S {\n    @discardableResult public static nonisolated func m() {}\n}\n",
        );
        assert_eq!(keys(&a), keys(&b));
        assert_eq!(keys(&a), ["func:f", "struct:S", "method:S.m"]);
    }

    #[test]
    fn macro_declaration_is_a_macro_unit() {
        let src = "@freestanding(expression)\nmacro stringify<T>(_ v: T) -> (T, String) = #externalMacro(module: \"M\", type: \"S\")\n";
        let d = check(src);
        let m = find(&d, "macro:stringify");
        assert_eq!((m.kind, m.name.as_str()), (DeclKind::Macro, "stringify"));
        assert_eq!((m.start_line, m.end_line), (1, 2));
    }

    // --- boundaries ---

    #[test]
    fn blank_lines_belong_to_the_previous_unit_and_comments_to_the_next() {
        let src = "func a() {}\n\n\n// about b\n/// doc for b\n@inlinable\nfunc b() {}\n";
        let d = check(src);
        assert_eq!(range(&d, "func:a"), (1, 3));
        assert_eq!(range(&d, "func:b"), (4, 7));
    }

    #[test]
    fn last_unit_extends_to_the_end_of_the_file() {
        let src = "func a() {}\n// trailing\n\n";
        let d = check(src);
        assert_eq!(range(&d, "func:a"), (1, line_count(src)));
    }

    #[test]
    fn same_line_units_join() {
        let src = "let a = 1; let b = 2\nfunc f() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["const:a", "func:f"]);
        assert_eq!(range(&d, "const:a"), (1, 1));
    }

    #[test]
    fn crlf_blank_lines_count_as_blank() {
        let src = "func a() {}\r\n\r\nfunc b() {}\r\n";
        let d = check(src);
        assert_eq!(range(&d, "func:a"), (1, 2));
        assert_eq!(range(&d, "func:b"), (3, 3));
    }

    #[test]
    fn crlf_without_a_trailing_newline() {
        let src = "import A\r\n\r\nstruct S {\r\n    func f() {}\r\n}";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "struct:S", "method:S.f"]);
        assert_eq!(range(&d, "header"), (1, 2));
        assert_eq!(range(&d, "method:S.f"), (4, 5));
    }

    // --- types: head + members ---

    #[test]
    fn struct_splits_into_head_and_members() {
        let src = "struct Box {\n    let width: Int\n    var height = 2\n\n    var area: Int { width * height }\n\n    func draw() {}\n\n    // helper\n    static let shared = Box(width: 1)\n    mutating func grow() {}\n}\n\nfunc after() {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:Box",
                "var:Box.area",
                "method:Box.draw",
                "method:Box.grow",
                "func:after"
            ]
        );
        let head = find(&d, "struct:Box");
        assert_eq!((head.kind, head.name.as_str()), (DeclKind::Struct, "Box"));
        assert_eq!(
            (head.start_line, head.end_line),
            (1, 4),
            "stored properties before the first member stay in the head"
        );
        let area = find(&d, "var:Box.area");
        assert_eq!((area.kind, area.name.as_str()), (DeclKind::Var, "Box.area"));
        assert_eq!(range(&d, "method:Box.draw"), (7, 8));
        assert_eq!(
            range(&d, "method:Box.grow"),
            (9, 13),
            "a comment and a stored property between members ride with the next; the last member owns the closing brace"
        );
        assert_eq!(find(&d, "method:Box.grow").name, "Box.grow");
        assert_eq!(range(&d, "func:after"), (14, 14));
    }

    #[test]
    fn head_without_stored_members_ends_at_the_opening_brace() {
        let src = "final class View {\n    // first\n    func a() {}\n}\n";
        let d = check(src);
        assert_eq!(range(&d, "class:View"), (1, 1));
        assert_eq!(range(&d, "method:View.a"), (2, 4));
        assert_eq!(find(&d, "class:View").kind, DeclKind::Class);
    }

    #[test]
    fn type_without_member_units_is_one_unit() {
        let src = "struct Point {\n    var x: Double\n    var y: Double\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["struct:Point"]);
        assert_eq!(range(&d, "struct:Point"), (1, 4));
    }

    #[test]
    fn one_line_type_is_one_unit() {
        let src = "import A\n\nenum E: Int { case a = 1, b; func f() {} }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "enum:E"]);
    }

    #[test]
    fn enum_cases_are_head_or_ride_along_and_methods_are_units() {
        let src = "enum Shape {\n    case circle(Double)\n    case square(Double)\n\n    var area: Double {\n        switch self {\n        case .circle(let r): return r * r\n        case .square(let s): return s * s\n        }\n    }\n\n    case triangle\n    func describe() -> String { \"\" }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["enum:Shape", "var:Shape.area", "method:Shape.describe"]
        );
        assert_eq!(find(&d, "enum:Shape").kind, DeclKind::Enum);
        assert_eq!(range(&d, "enum:Shape"), (1, 4));
        assert_eq!(range(&d, "var:Shape.area"), (5, 11));
        assert_eq!(range(&d, "method:Shape.describe"), (12, 14));
    }

    #[test]
    fn actor_splits_like_a_class() {
        let src = "actor Counter {\n    var value = 0\n    func increment() { value += 1 }\n}\n";
        let d = check(src);
        let a = find(&d, "actor:Counter");
        assert_eq!((a.kind, a.name.as_str()), (DeclKind::Actor, "Counter"));
        assert_eq!(range(&d, "actor:Counter"), (1, 2));
        assert_eq!(range(&d, "method:Counter.increment"), (3, 4));
    }

    #[test]
    fn init_deinit_subscript_are_methods() {
        let src = "class C {\n    init(x: Int) {}\n    deinit {}\n    subscript(i: Int) -> Int { i }\n}\n";
        let d = check(src);
        let names: Vec<(&str, &str, DeclKind)> = d
            .iter()
            .map(|x| (x.key.as_str(), x.name.as_str(), x.kind))
            .collect();
        assert_eq!(
            names,
            [
                ("class:C", "C", DeclKind::Class),
                ("method:C.init", "C.init", DeclKind::Method),
                ("method:C.deinit", "C.deinit", DeclKind::Method),
                ("method:C.subscript", "C.subscript", DeclKind::Method),
            ]
        );
        assert_eq!(
            find(&d, "method:C.init").name_span,
            Some(NameSpan {
                line: 2,
                start_char: 4,
                end_char: 8
            })
        );
        assert_eq!(
            find(&d, "method:C.deinit").name_span,
            Some(NameSpan {
                line: 3,
                start_char: 4,
                end_char: 10
            })
        );
    }

    #[test]
    fn init_modifiers_and_failable_mark_do_not_affect_the_key() {
        let src = "class C {\n    public required convenience init?() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:C", "method:C.init"]);
    }

    #[test]
    fn computed_properties_and_observers_are_units_stored_ones_are_not() {
        let src = "struct S {\n    var stored = 1\n    lazy var lazyStored = 2\n    var getter: Int { 1 }\n    var getSet: Int {\n        get { 1 }\n        set {}\n    }\n    var observed: Int = 0 {\n        didSet { print(observed) }\n    }\n    var willObserved: Int = 0 {\n        willSet {}\n    }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:S",
                "var:S.getter",
                "var:S.getSet",
                "var:S.observed",
                "var:S.willObserved"
            ]
        );
        assert_eq!(range(&d, "struct:S"), (1, 3));
    }

    #[test]
    fn swiftui_view_body_is_a_var_unit() {
        let src = "import SwiftUI\n\nstruct ContentView: View {\n    @State private var count = 0\n\n    var body: some View {\n        Text(\"\\(count)\")\n    }\n}\n\n#Preview {\n    ContentView()\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "struct:ContentView",
                "var:ContentView.body",
                "stmt:#Preview"
            ]
        );
        assert_eq!(range(&d, "struct:ContentView"), (3, 5));
        assert_eq!(range(&d, "var:ContentView.body"), (6, 10));
        let p = find(&d, "stmt:#Preview");
        assert_eq!((p.kind, p.name.as_str()), (DeclKind::Stmt, "#Preview"));
        assert_eq!((p.start_line, p.end_line), (11, 13));
        assert_eq!(p.name_span, None);
    }

    #[test]
    fn nested_types_split_recursively_with_the_outer_name() {
        let src = "struct Outer {\n    let a = 1\n    struct Inner {\n        let b = 2\n        func g() {}\n        enum Deep {\n            case x\n            func h() {}\n        }\n    }\n    func f() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:Outer",
                "struct:Outer.Inner",
                "method:Outer.Inner.g",
                "enum:Outer.Inner.Deep",
                "method:Outer.Inner.Deep.h",
                "method:Outer.f"
            ]
        );
        assert_eq!(find(&d, "struct:Outer.Inner").name, "Outer.Inner");
        assert_eq!(range(&d, "struct:Outer"), (1, 2));
        assert_eq!(range(&d, "struct:Outer.Inner"), (3, 4));
        assert_eq!(range(&d, "enum:Outer.Inner.Deep"), (6, 7));
        assert_eq!(
            range(&d, "method:Outer.Inner.Deep.h"),
            (8, 10),
            "owns Deep's and Inner's closing braces"
        );
        assert_eq!(range(&d, "method:Outer.f"), (11, 12));
    }

    #[test]
    fn nested_type_without_members_is_one_member_unit() {
        let src = "enum Namespace {\n    struct Config {\n        let a: Int\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["enum:Namespace", "struct:Namespace.Config"]);
        assert_eq!(range(&d, "enum:Namespace"), (1, 1));
        assert_eq!(range(&d, "struct:Namespace.Config"), (2, 5));
    }

    #[test]
    fn nested_protocol_is_a_member_unit() {
        let src = "enum NS {\n    protocol Delegate {\n        func done()\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["enum:NS", "protocol:NS.Delegate"]);
    }

    #[test]
    fn nested_typealias_stays_in_the_head() {
        let src = "struct S {\n    typealias ID = Int\n    func f() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["struct:S", "method:S.f"]);
        assert_eq!(range(&d, "struct:S"), (1, 2));
    }

    #[test]
    fn functions_inside_function_bodies_are_not_units() {
        let src = "func outer() {\n    func inner() {}\n    struct Local { func m() {} }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:outer"]);
    }

    #[test]
    fn head_ish_members_after_the_last_member_go_to_the_last_member() {
        // Accepted trade-off (like a TypeScript class's trailing field):
        // a stored property or case after the last member unit — even after
        // a nested type — belongs to that last unit.
        let src = "enum Reason {\n    case a\n    struct Detail {\n        func g() {}\n    }\n    case b\n    case c\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "enum:Reason",
                "struct:Reason.Detail",
                "method:Reason.Detail.g"
            ]
        );
        assert_eq!(range(&d, "method:Reason.Detail.g"), (4, 8));

        let src = "struct S {\n    func f() {}\n    let trailing = 1\n}\n";
        let d = check(src);
        assert_eq!(range(&d, "method:S.f"), (2, 4));
    }

    #[test]
    fn unnamed_top_level_bindings_ride_along() {
        let src =
            "let _ = setup()\nvar _ = 1\nlet (_, _) = pair()\nlet (a, _) = pair()\nfunc f() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["const:a", "func:f"]);
        assert_eq!(range(&d, "const:a"), (1, 4), "the unnamed ones ride into a");
        let d = check("func f() {}\nlet _ = setup()\n");
        assert_eq!(keys(&d), ["func:f"]);
    }

    // --- extensions ---

    #[test]
    fn extension_key_has_conformances_and_where_clause_members_use_the_type_name() {
        let src = "extension Point: CustomStringConvertible, Equatable {\n    var description: String { \"\" }\n    func f() {}\n}\n\nextension Array where Element: Equatable {\n    func g() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "extension:Point: CustomStringConvertible, Equatable",
                "var:Point.description",
                "method:Point.f",
                "extension:Array where Element: Equatable",
                "method:Array.g"
            ]
        );
        let e = find(&d, "extension:Point: CustomStringConvertible, Equatable");
        assert_eq!(e.kind, DeclKind::Extension);
        assert_eq!(e.name, "Point: CustomStringConvertible, Equatable");
        assert_eq!(
            e.name_span,
            Some(NameSpan {
                line: 1,
                start_char: 10,
                end_char: 15
            })
        );
    }

    #[test]
    fn extension_name_collapses_whitespace_and_skips_comments() {
        let src =
            "extension   Foo :\n    A,   /* why */ B\n    where T ==  Int {\n    func f() {}\n}\n";
        let d = check(src);
        let e = &d[0];
        assert_eq!(e.key, "extension:Foo: A, B where T == Int");
        assert_eq!(e.name, "Foo: A, B where T == Int");
    }

    #[test]
    fn method_key_is_the_same_in_the_type_and_in_an_extension() {
        let in_type = check("struct P {\n    func f() {}\n}\n");
        let in_ext = check("struct P {}\n\nextension P: Hashable {\n    func f() {}\n}\n");
        assert_eq!(find(&in_type, "method:P.f").name, "P.f");
        assert_eq!(find(&in_ext, "method:P.f").name, "P.f");
    }

    #[test]
    fn extensions_without_conformance_collide_into_dedupe() {
        let src = "extension Foo {\n    func a() {}\n}\n\nextension Foo {\n    func b() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "extension:Foo",
                "method:Foo.a",
                "extension:Foo#2",
                "method:Foo.b"
            ]
        );
    }

    #[test]
    fn extension_of_a_nested_type_and_nested_type_in_an_extension() {
        let src = "extension Outer.Inner {\n    func f() {}\n}\n\nextension Outer {\n    struct Other {\n        func g() {}\n    }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "extension:Outer.Inner",
                "method:Outer.Inner.f",
                "extension:Outer",
                "struct:Outer.Other",
                "method:Outer.Other.g"
            ]
        );
    }

    #[test]
    fn extension_members_drop_generic_arguments_the_extension_keeps_them() {
        let src = "extension Array<Int> {\n    func f() {}\n}\n\nextension Outer<T>.Inner where T: P {\n    func g() {}\n}\n\nextension [Int] {\n    func h() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "extension:Array<Int>",
                "method:Array.f",
                "extension:Outer<T>.Inner where T: P",
                "method:Outer.Inner.g",
                "extension:[Int]",
                "method:[Int].h"
            ]
        );
    }

    #[test]
    fn strip_generic_args_handles_nesting_and_function_types() {
        assert_eq!(strip_generic_args("Array<Int>"), "Array");
        assert_eq!(strip_generic_args("Three<Three<Player?>>"), "Three");
        assert_eq!(strip_generic_args("Box<() -> Int>.Inner"), "Box.Inner");
        assert_eq!(strip_generic_args("[Int]"), "[Int]");
    }

    // --- overloads ---

    #[test]
    fn a_single_function_keys_by_name_only() {
        let d = check("struct V {\n    init(x: Int) {}\n    func f(_ a: Int) {}\n}\n");
        assert_eq!(keys(&d), ["struct:V", "method:V.init", "method:V.f"]);
    }

    #[test]
    fn overloads_get_argument_labels_on_every_colliding_unit() {
        let src = "struct View {\n    init(x: Int) {}\n    init(_ y: Int, z w: Int) {}\n    init() {}\n    func draw() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:View",
                "method:View.init(x:)",
                "method:View.init(_:z:)",
                "method:View.init()",
                "method:View.draw"
            ]
        );
        assert!(
            d.iter()
                .filter(|x| x.kind == DeclKind::Method)
                .all(|x| !x.name.contains('(')),
            "names never carry labels: {d:#?}"
        );
    }

    #[test]
    fn overloads_across_the_type_and_its_extensions_are_one_scope() {
        let src =
            "struct P {\n    func f(a: Int) {}\n}\n\nextension P: Q {\n    func f(b: Int) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:P",
                "method:P.f(a:)",
                "extension:P: Q",
                "method:P.f(b:)"
            ]
        );
    }

    #[test]
    fn top_level_overloads_and_same_name_in_other_scopes() {
        let src = "func f(a: Int) {}\nfunc f(b: Int) {}\nstruct S {\n    func f(a: Int) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["func:f(a:)", "func:f(b:)", "struct:S", "method:S.f"],
            "S.f is alone in its own scope"
        );
    }

    #[test]
    fn overloads_across_a_nested_type_and_an_extension_of_it() {
        let src = "struct A {\n    struct B {\n        func f(x: Int) {}\n    }\n}\n\nextension A.B {\n    func f(y: Int) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:A",
                "struct:A.B",
                "method:A.B.f(x:)",
                "extension:A.B",
                "method:A.B.f(y:)"
            ]
        );
    }

    #[test]
    fn identical_overload_labels_fall_back_to_dedupe() {
        let src = "func f(a: Int) {}\nfunc f(a: String) {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f(a:)", "func:f(a:)#2"]);
    }

    #[test]
    fn backticked_labels_are_kept_as_written() {
        let src = "func f(`in` a: Int) {}\nfunc f() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f(`in`:)", "func:f()"]);
    }

    #[test]
    fn subscript_overloads_use_parameter_names() {
        let src = "struct S {\n    subscript(i: Int) -> Int { i }\n    subscript(key k: String) -> Int { 0 }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:S",
                "method:S.subscript(i:)",
                "method:S.subscript(key:)"
            ]
        );
    }

    #[test]
    fn if_as_the_first_member_of_a_type_body_is_tolerated() {
        // The grammar puts an empty ERROR node right before such a `#if`.
        for src in [
            "struct S {\n#if os(iOS)\n    func f() {}\n#endif\n}\n",
            "struct S {\n    #if os(iOS)\n    func f() {}\n    #endif\n}\n",
            "struct S {\n    // c\n#if os(iOS)\n    func f() {}\n#endif\n}\n",
        ] {
            assert!(
                error_nodes(src).iter().any(|(kind, _)| kind == "ERROR"),
                "the fixture must actually contain the empty ERROR: {src}"
            );
            let d = check(src);
            assert_eq!(keys(&d), ["struct:S", "method:S.f"], "src: {src}");
            assert_eq!(range(&d, "struct:S"), (1, 1));
        }
    }

    #[test]
    fn computed_properties_never_get_labels() {
        let src = "struct S {\n#if os(iOS)\n    var x: Int { 1 }\n#else\n    var x: Int { 2 }\n#endif\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["struct:S", "var:S.x", "var:S.x#2"]);
    }

    // --- #if directives ---

    #[test]
    fn if_rides_with_the_next_unit_and_else_endif_with_the_previous() {
        let src = "func a() {}\n\n#if DEBUG\nfunc dbg() {}\n#elseif os(iOS)\nfunc dbg() {}\n#else\nfunc dbg() {}\n#endif\n\nfunc b() {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:a",
                "func:dbg()",
                "func:dbg()#2",
                "func:dbg()#3",
                "func:b"
            ]
        );
        assert_eq!(range(&d, "func:a"), (1, 2));
        assert_eq!(range(&d, "func:dbg()"), (3, 5));
        assert_eq!(range(&d, "func:dbg()#2"), (6, 7));
        assert_eq!(range(&d, "func:dbg()#3"), (8, 10));
        assert_eq!(range(&d, "func:b"), (11, 11), "#endif stays out of b");
    }

    #[test]
    fn if_around_imports_stays_in_the_header() {
        let src = "import Foundation\n#if canImport(UIKit)\nimport UIKit\n#endif\n\nfunc f() {}\n";
        let d = check(src);
        assert_eq!(range(&d, "header"), (1, 5));
        assert_eq!(range(&d, "func:f"), (6, 6));
    }

    #[test]
    fn leading_if_without_imports_rides_with_the_first_unit() {
        let src = "#if DEBUG\nfunc f() {}\n#endif\nfunc g() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        assert_eq!(range(&d, "func:f"), (1, 3));
    }

    #[test]
    fn directives_inside_a_type_body() {
        let src = "struct S {\n    let a = 1\n#if DEBUG\n    let debugOnly = 2\n#endif\n    func f() {}\n#if DEBUG\n    func g() {}\n#endif\n    func h() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["struct:S", "method:S.f", "method:S.g", "method:S.h"]
        );
        assert_eq!(range(&d, "struct:S"), (1, 5), "a head-level #if block");
        assert_eq!(range(&d, "method:S.f"), (6, 6));
        assert_eq!(range(&d, "method:S.g"), (7, 9));
        assert_eq!(range(&d, "method:S.h"), (10, 11));
    }

    #[test]
    fn whole_file_wrapped_in_if() {
        let src = "#if os(iOS)\nimport UIKit\n\nfinal class VC: UIViewController {\n    override func viewDidLoad() {}\n}\n#endif\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "class:VC", "method:VC.viewDidLoad"]);
        assert_eq!(range(&d, "header"), (1, 3));
        assert_eq!(range(&d, "method:VC.viewDidLoad"), (5, 7));
    }

    // --- statements ---

    #[test]
    fn top_level_calls_key_by_callee_and_first_argument() {
        let src = "print(\"hello\")\nsetup(config)\napp.router.start(Mode.fast)\nrun()\nlog(name: \"x\")\n";
        let d = check(src);
        let pairs: Vec<(&str, &str)> = d
            .iter()
            .map(|x| (x.key.as_str(), x.name.as_str()))
            .collect();
        assert_eq!(
            pairs,
            [
                ("stmt:print:hello", "print \"hello\""),
                ("stmt:setup:config", "setup config"),
                (
                    "stmt:app.router.start:Mode.fast",
                    "app.router.start Mode.fast"
                ),
                ("stmt:run", "run"),
                ("stmt:log:x", "log \"x\""),
            ]
        );
        assert!(d.iter().all(|x| x.kind == DeclKind::Stmt));
    }

    #[test]
    fn escaped_string_argument_keeps_the_escape_as_written() {
        let d = check("print(\"a\\tb\")\n");
        let s = find(&d, "stmt:print:a\\tb");
        assert_eq!(s.name, "print \"a\\tb\"");
    }

    #[test]
    fn unusable_first_arguments_leave_just_the_callee() {
        let src = "a(\"x\\(y)\")\nb(\"\"\"\nmulti\n\"\"\")\nc(#\"raw\"#)\nd(.foo)\ne(1)\nf(\"\")\ng { }\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "stmt:a", "stmt:b", "stmt:c", "stmt:d", "stmt:e", "stmt:f", "stmt:g"
            ]
        );
    }

    #[test]
    fn try_await_and_chained_calls() {
        let src = "try await main(\"x\")\nmake()()\nBuilder(\"b\").build()\n";
        let d = check(src);
        assert_eq!(keys(&d), ["stmt:main:x", "stmt:make", "stmt:Builder:b"]);
    }

    #[test]
    fn preview_macro_with_a_title() {
        let src = "#Preview(\"Dark\") {\n    Text(\"x\")\n}\n\n#Preview {\n    Text(\"y\")\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["stmt:#Preview:Dark", "stmt:#Preview"]);
        assert_eq!(find(&d, "stmt:#Preview:Dark").name, "#Preview \"Dark\"");
        assert_eq!(range(&d, "stmt:#Preview:Dark"), (1, 4));
    }

    #[test]
    fn other_top_level_statements_ride_along() {
        let src = "var x = 0\nx += 1\nif x > 0 {\n    print(x)\n}\nfunc f() {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["var:x", "func:f"]);
        assert_eq!(range(&d, "func:f"), (2, 6));
    }

    // --- syntax errors ---

    #[test]
    fn errors_inside_bodies_keep_the_split() {
        // `send(())` (an empty tuple) is one of the forms tree-sitter-swift
        // misreads — here inside a function body and a closure.
        let src = "struct Feature {\n    func reduce() {\n        send(())\n    }\n    var effect: Int {\n        run { send(()) }\n        return 0\n    }\n}\nsend(())\n";
        assert!(
            !error_nodes(src).is_empty(),
            "the fixture must actually contain an error"
        );
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "struct:Feature",
                "method:Feature.reduce",
                "var:Feature.effect",
                "stmt:send"
            ]
        );
        assert_eq!(range(&d, "method:Feature.reduce"), (2, 4));
    }

    /// The error/missing nodes of `src`'s tree, as `(kind, line)`.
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
            .with(|p| p.borrow_mut().parse(src.as_bytes(), None))
            .unwrap();
        let mut out = Vec::new();
        walk(tree.root_node(), &mut out);
        out
    }

    #[test]
    fn errors_outside_bodies_degrade_to_parse_error() {
        // `@Option()`'s empty argument list is misread inside the
        // attribute, which isn't a body.
        let src = "struct Cmd {\n    @Option() var x: Int\n}\n";
        assert!(!error_nodes(src).is_empty());
        assert_eq!(SwiftLanguage.decls(src.as_bytes()), Err(ParseError));
    }

    #[test]
    fn broken_declarations_are_a_parse_error() {
        for src in ["func f( {\n", "struct S {\n    case x\n}\n", "class {\n}\n"] {
            assert_eq!(
                SwiftLanguage.decls(src.as_bytes()),
                Err(ParseError),
                "src: {src}"
            );
        }
    }

    #[test]
    fn invalid_utf8_and_nul_are_parse_errors() {
        assert_eq!(SwiftLanguage.decls(b"func f() {}\xff\n"), Err(ParseError));
        assert_eq!(SwiftLanguage.decls(b"func f() {}\0\n"), Err(ParseError));
    }

    #[test]
    fn an_error_swallowing_a_later_declaration_is_a_parse_error() {
        // From swift-syntax's StringLiteralExprSyntaxTests.swift: the grammar
        // misreads the raw multi-line string, and the ERROR inside the
        // call's arguments runs on into `testEscapePoundsAfterConsecutiveQuotes`
        // — tolerating it would fold that method into the first one.
        let src = concat!(
            "struct T {\n",
            "  func testEscapePounds() {\n",
            "    assertBuildResult(\n",
            "      StringLiteralExprSyntax(content: ###\"#####\"foobar\"##foobar\"#foobar\"###),\n",
            "      #####\"\"\"\n",
            "      ###\"#####\"foobar\"##foobar\"#foobar\"###\n",
            "      \"\"\"#####\n",
            "    )\n",
            "  }\n",
            "\n",
            "  func testEscapePoundsAfterConsecutiveQuotes() {\n",
            "    assertBuildResult(\n",
            "      StringLiteralExprSyntax(content: ##\"foobar\"\"#\"##),\n",
            "      \"\"\"\n",
            "      ##\"foobar\"\"#\"##\n",
            "      \"\"\"\n",
            "    )\n",
            "  }\n",
            "\n",
            "  func c() {}\n",
            "}\n",
        );
        assert!(
            error_nodes(src)
                .iter()
                .any(|(kind, line)| kind == "ERROR" && *line == 5),
            "the fixture must actually contain the swallowing ERROR: {:?}",
            error_nodes(src)
        );
        assert_eq!(SwiftLanguage.decls(src.as_bytes()), Err(ParseError));
    }

    #[test]
    fn starts_with_declaration_skips_attributes_and_modifiers() {
        for line in [
            "  func f() {",
            "  @MainActor func f() {",
            "  @available(iOS 13, *) public static func f() {",
            "  private(set) var x = 1",
            "  class func f() {",
            "  init(x: Int) {",
            "  init?() {",
            "  let x = 1",
            "  extension Foo {",
            "  @objc(foo:) dynamic func f() {",
        ] {
            assert!(starts_with_declaration(line), "{line:?}");
        }
        for line in [
            "      ##\"foobar\"\"#\"##",
            "    )",
            "  }",
            "  functional()",
            "  letter = 1",
            "  case .a:",
            "  // func f()",
            "",
        ] {
            assert!(!starts_with_declaration(line), "{line:?}");
        }
    }

    #[test]
    fn errors_in_top_level_call_arguments_and_closures_are_tolerated() {
        let src = "send(())\nrun {\n    send(())\n}\nfunc f() {}\n";
        assert!(!error_nodes(src).is_empty());
        let d = check(src);
        assert_eq!(keys(&d), ["stmt:send", "stmt:run", "func:f"]);
        assert_eq!(range(&d, "stmt:run"), (2, 4));
    }

    #[test]
    fn if_as_the_first_member_of_an_enum_or_protocol_body_is_tolerated() {
        let e =
            "enum E {\n#if DEBUG\n    case debug\n#endif\n    case release\n    func f() {}\n}\n";
        assert!(error_nodes(e).iter().any(|(kind, _)| kind == "ERROR"));
        let d = check(e);
        assert_eq!(keys(&d), ["enum:E", "method:E.f"]);
        assert_eq!(range(&d, "enum:E"), (1, 5));

        let p = "protocol P {\n#if DEBUG\n    func debug()\n#endif\n    func f()\n}\n";
        assert!(error_nodes(p).iter().any(|(kind, _)| kind == "ERROR"));
        let d = check(p);
        assert_eq!(keys(&d), ["protocol:P"]);
    }

    #[test]
    fn empty_error_elsewhere_is_not_tolerated() {
        // At the top level the grammar reads a leading `#if` fine, so the
        // empty-ERROR exception never needs to apply outside a type body;
        // a real error there still degrades.
        let src = "#if DEBUG\nfunc f( {\n#endif\n";
        assert_eq!(SwiftLanguage.decls(src.as_bytes()), Err(ParseError));
    }

    // --- hashes and dispatch ---

    #[test]
    fn editing_one_member_leaves_the_others_hashes_alone() {
        let a = check("struct S {\n    func f() { 1 }\n\n    func g() { 2 }\n}\n");
        let b = check("struct S {\n    func f() { 1 }\n\n    func g() { 3 }\n}\n");
        assert_eq!(find(&a, "struct:S").hash, find(&b, "struct:S").hash);
        assert_eq!(find(&a, "method:S.f").hash, find(&b, "method:S.f").hash);
        assert_ne!(find(&a, "method:S.g").hash, find(&b, "method:S.g").hash);
    }

    #[test]
    fn outline_dispatches_swift_paths() {
        assert!(matches!(
            outline("Sources/App/App.swift", b"struct App {}\n"),
            Outline::Decls(_)
        ));
    }

    // --- deep trees ---

    /// Runs `outline` on a thread with a 2 MB stack (tokio's blocking
    /// threads have 2 MiB): a walk that recurses once per tree level dies
    /// there on a tree tens of thousands of levels deep.
    fn outline_on_small_stack(src: String) -> Outline {
        std::thread::Builder::new()
            .stack_size(2 << 20)
            .spawn(move || outline("Deep.swift", src.as_bytes()))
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
        let _ = outline_on_small_stack(format!(
            "func f() {{ {} let x = ; {} }}",
            "do {".repeat(n),
            "}".repeat(n)
        ));
        let _ = outline_on_small_stack(format!(
            "func f() {{ let x = {}1 + ){} }}",
            "(".repeat(n),
            ")".repeat(n)
        ));
        let _ = outline_on_small_stack(format!("let x = {}1 + ;{}", "(".repeat(n), ")".repeat(n)));
    }

    #[test]
    fn deep_binding_patterns_do_not_overflow_the_stack() {
        let n = 50_000;
        let tail = "\nfunc g() {}\n";
        for src in [
            format!("let {}a{} = 1{tail}", "(".repeat(n), ")".repeat(n)),
            format!("let {}a, b{} = 1{tail}", "(".repeat(n), ", c)".repeat(n)),
            format!("var {}a{}: Int {{ 1 }}{tail}", "(".repeat(n), ")".repeat(n)),
            format!(
                "struct S {{ var {}a, b{}: Int {{ 1 }} }}{tail}",
                "(".repeat(n),
                ", c)".repeat(n)
            ),
        ] {
            let _ = outline_on_small_stack(src);
        }
    }

    #[test]
    fn very_long_call_chains_do_not_overflow_the_stack() {
        let n = 50_000;
        let _ = outline_on_small_stack(format!("f{}\nfunc g() {{}}\n", "()".repeat(n)));
        let _ = outline_on_small_stack(format!("a{}\nfunc g() {{}}\n", ".b()".repeat(n)));
    }

    #[test]
    fn deep_type_nesting_is_a_parse_error_without_overflow() {
        let n = 50_000;
        let src = format!("{}{}", "struct A { ".repeat(n), "}".repeat(n));
        assert!(outline_is_parse_error(&outline_on_small_stack(src)));
    }

    #[test]
    fn nesting_limit_boundary() {
        // The top-level list is level 0; a list at level 100 is an error.
        let structs = |k: usize| format!("{}{}", "struct A { ".repeat(k), "}".repeat(k));
        assert!(!outline_is_parse_error(&outline(
            "a.swift",
            structs(99).as_bytes()
        )));
        assert!(outline_is_parse_error(&outline(
            "a.swift",
            structs(100).as_bytes()
        )));
    }

    #[test]
    fn call_chain_key_uses_the_innermost_callee() {
        let d = decls("make()()\nfunc g() {}\n");
        assert!(d.iter().any(|d| d.key == "stmt:make"));
        let d = decls("A().b()\nfunc g() {}\n");
        assert!(d.iter().any(|d| d.key == "stmt:A"));
    }
}
