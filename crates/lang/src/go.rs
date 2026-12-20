//! Go declaration extraction via `tree-sitter-go`.
//!
//! ## Unit boundaries
//!
//! The header unit always starts at line 1. Before the blank-run
//! extension described below, its end line `H` is the last line of the
//! last `import_declaration` that precedes the file's first declaration,
//! if any, else the last line of the `package_clause`, else (a file with
//! no declarations at all, so there is nothing to precede — including the
//! degenerate case of no `package_clause` either, e.g. an empty or
//! comment/whitespace-only file) the whole file. Comments between the
//! last import and the first declaration are *not* part of the header:
//! they are the leading doc comment of the declaration that follows, per
//! the next rule.
//!
//! `tree-sitter-go`'s `source_file` is a flat, unordered repeat of
//! `package_clause` / `import_declaration` / top-level declarations: a
//! file with a declaration *before* its `package_clause`/imports, or
//! with no `package_clause` at all despite having declarations, parses
//! with `has_error() == false` even though it is not valid Go. Since
//! there is no well-defined header for such a file, [`GoLanguage::decls`]
//! validates that every `package_clause`/`import_declaration` node
//! precedes the first declaration node (and that a `package_clause`
//! exists at all, if there are any declarations) and returns
//! [`ParseError`] otherwise, rather than degrade to something whose
//! ranges would need clamping or reordering.
//!
//! Every unit ends at the last line of the run of blank lines
//! (`line.trim().is_empty()`) that immediately follows its syntactic
//! end — the declaration node's last line, or, for the header, the last
//! import or the package clause — so the next unit starts at the first
//! following non-blank line and still owns its own leading comments (a
//! comment is not blank, so the blank-run extension never reaches past
//! one — comments between two declarations still belong to the
//! *following* declaration); the last unit still extends to the file's
//! last line, so trailing comments *and* blank lines after the last
//! declaration are included too.
//!
//! Blank lines go with the *preceding* unit, not the following one, for a
//! concrete reason: a diff against an unmodified file represents an
//! inserted declaration as a contiguous added run ending with the blank
//! line that separates it from what follows it (`comment, decl, BLANK`).
//! If that blank belonged to the *next* unit instead, an untouched
//! declaration below the insertion would come back with one changed
//! line — the blank — for no edit of its own. The accepted residue of
//! this choice is the mirror case: appending a declaration at the end of
//! a file starts its added run with a blank line, which now lands on the
//! *preceding* declaration instead of the new one. That is still a false
//! change, but a file has only one end, so it happens at most once per
//! file, rather than once per insertion.
//!
//! A grouped declaration (`type ( ... )`, `const ( ... )`, `var ( ... )`)
//! is always a single unit spanning the whole block; it is never split
//! per-spec. Its name/key come from the first spec.
//!
//! ## Syntax errors
//!
//! `tree-sitter-go` 0.25.0 predates Go 1.26's `new(expr)`: it reads the
//! first argument of `new(` / `make(` as a type, so `new("x")`, `new(1)` and
//! `new(f())` become `ERROR` nodes. An `ERROR`/`MISSING` node doesn't
//! degrade the file as long as each one sits inside a function, method or
//! function-literal body (`block`) or an `expression_list` (which also
//! holds the initializer of a top-level `var` / `const`)
//! ([`errors_confined_to_bodies`]): a unit's boundary comes from its
//! declaration node and its hash from its raw bytes, so a misread
//! expression never changes the result — unless the misread runs on past
//! the end of the body: an error node whose text has a line starting with a
//! declaration — any line after its first, or the first too when the node
//! begins its line ([`swallows_a_declaration`]) — is not tolerated, since
//! the declaration it swallowed would silently fold into this unit; so is a
//! missing `}` (an unclosed block, which the grammar papers over by reading
//! the declarations after it as function literals) and an `ERROR` directly
//! under a `func_literal` (a literal has no name: `func Name(` was read as
//! one after an unclosed composite literal). Any other error position (the
//! top level, a declaration's name, receiver or type) is a [`ParseError`].
use std::cell::RefCell;

use tree_sitter::{Node, Parser};

use crate::partition::{self, HeaderSpec, UnitSpec, first_descendant_of_kinds};
use crate::{Decl, DeclKind, NameSpan, ParseError};

thread_local! {
    /// `tree_sitter::Parser` is not `Send`, so each thread gets its own,
    /// built once and reused rather than reconstructed per call.
    static PARSER: RefCell<Parser> = RefCell::new(new_parser());
}

fn new_parser() -> Parser {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_go::LANGUAGE.into())
        .expect("tree-sitter-go grammar failed to load");
    parser
}

/// Rules for [`member_span`](crate::member_span): member declaration kinds
/// and the kinds the ancestor walk must not climb out of.
const MEMBERS: crate::member::MemberTable = crate::member::MemberTable {
    kinds: &[
        "field_declaration",
        "method_elem",
        "const_spec",
        "var_spec",
        "type_spec",
        "type_alias",
    ],
    stops: &["type_parameter_list", "parameter_list", "block"],
    tolerate_errors: Some(member_errors_tolerated),
    anchor: member_anchor,
    hoisted_comment_lists: &["statement_list"],
    end_line: crate::member::node_end_line,
    stop_edge: crate::member::no_stop_edge,
};

/// [`MemberTable::tolerate_errors`](crate::member::MemberTable::tolerate_errors)
/// for Go: the same tolerance as [`GoLanguage::decls`](crate::Language::decls).
fn member_errors_tolerated(root: Node, src: &[u8]) -> bool {
    root.kind() == "source_file" && errors_confined_to_bodies(root, src)
}

/// [`MemberTable::anchor`](crate::member::MemberTable::anchor) for Go: an
/// unparenthesized `type X ...` / `var x ...` / `const x ...` has its doc
/// comment (and its keyword line) on the enclosing `*_declaration`, so that
/// is the node to measure; a spec inside `( ... )` is measured on its own.
fn member_anchor(spec: Node) -> Node {
    match spec.parent() {
        Some(decl)
            if matches!(
                decl.kind(),
                "type_declaration" | "var_declaration" | "const_declaration"
            ) && !(0..decl.child_count())
                .any(|i| decl.child(i).is_some_and(|c| c.kind() == "(")) =>
        {
            decl
        }
        _ => spec,
    }
}

/// The identifier naming the function a Go `call_expression` calls (docs/design.md
/// §72): `f` of `f()`, `b` of `a.b()`, `F` of `F[T]()` (also `pkg.F[T]()`, whose
/// `F` is the selector's field). When a type argument is a type name
/// (`Wrap[int](x)`, `pkg.Wrap[[]int](x)`) the grammar reads the whole call as a
/// `type_conversion_expression` to a `generic_type`, whose name is taken. The grammar reads `F[T]()` as an
/// `index_expression` callee but `F[A, B]()` as a call with `type_arguments`
/// on a plain callee; both name `F`. Any other callee (a parenthesized
/// expression, a function literal) is not named.
fn go_call_name(node: Node) -> Option<Node> {
    if node.kind() == "type_conversion_expression" {
        // `Wrap[int](x)` (a type argument that is a type name, not an
        // expression) is read as a conversion to the generic type `Wrap[int]`:
        // its name is the callee. A plain `[]byte(x)` is not named.
        let generic = node.child_by_field_name("type")?;
        if generic.kind() != "generic_type" {
            return None;
        }
        let name = generic.child_by_field_name("type")?;
        return match name.kind() {
            "type_identifier" => Some(name),
            "qualified_type" => name.child_by_field_name("name"),
            _ => None,
        };
    }
    if node.kind() != "call_expression" {
        return None;
    }
    let mut callee = node.child_by_field_name("function")?;
    if callee.kind() == "index_expression" {
        // `handlers[0]()` indexes a collection: a literal is never a type
        // argument. (`F[T]()` and `m[k]()` look alike, so those are named.)
        if callee
            .child_by_field_name("index")?
            .kind()
            .ends_with("_literal")
        {
            return None;
        }
        callee = callee.child_by_field_name("operand")?;
    }
    match callee.kind() {
        "identifier" => Some(callee),
        "selector_expression" => callee.child_by_field_name("field"),
        _ => None,
    }
}

/// [`crate::Language`] implementation for Go, backed by `tree-sitter-go`.
pub struct GoLanguage;

impl crate::Language for GoLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_go::LANGUAGE.into())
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
            go_call_name,
        )
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        // A Go source file is UTF-8 text; reject anything else up front
        // rather than let tree-sitter parse arbitrary bytes.
        partition::validate_text(src)?;

        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .ok_or(ParseError)?;
        let root = tree.root_node();
        if root.kind() != "source_file" || !errors_confined_to_bodies(root, src) {
            return Err(ParseError);
        }

        let mut cursor = root.walk();
        let children: Vec<Node> = root.children(&mut cursor).collect();

        // Index (within `children`) of the first top-level declaration
        // node, if any.
        let first_decl_index = children.iter().position(|n| is_decl_kind(n.kind()));

        if let Some(fdi) = first_decl_index {
            // A `package_clause`/`import_declaration` at or after the
            // first declaration is out of place (not valid Go, even
            // though the grammar's flat repeat parses it without error).
            let misplaced = children[fdi..]
                .iter()
                .any(|n| n.kind() == "package_clause" || n.kind() == "import_declaration");
            if misplaced {
                return Err(ParseError);
            }
            let has_package_before = children[..fdi].iter().any(|n| n.kind() == "package_clause");
            if !has_package_before {
                return Err(ParseError);
            }
        }

        let package_clause = children
            .iter()
            .find(|n| n.kind() == "package_clause")
            .copied();
        let last_import = children
            .iter()
            .rev()
            .find(|n| n.kind() == "import_declaration")
            .copied();

        let header_name = match package_clause {
            Some(pc) => {
                let ident = first_code_child(pc)
                    .and_then(|n| n.utf8_text(src).ok())
                    .unwrap_or("");
                format!("package {ident}")
            }
            None => "package".to_string(),
        };

        let decl_nodes: Vec<Node> = children
            .iter()
            .filter(|n| is_decl_kind(n.kind()))
            .copied()
            .collect();

        // `None` only when there's neither an import nor a package clause
        // at all — which `build_decls` only ever sees when `decl_nodes` is
        // also empty (else it's a `ParseError` already, via the validation
        // above), so it's never asked to make sense of "no header marker,
        // but there are declarations" for Go specifically.
        let header_syntactic_end = last_import.or(package_clause).map(end_line);
        debug_assert!(
            header_syntactic_end.is_some() || decl_nodes.is_empty(),
            "validated above: a package clause precedes the first declaration when there are any"
        );

        let mut units = Vec::with_capacity(decl_nodes.len());
        for node in &decl_nodes {
            let (kind, name, name_span, receiver) = decl_kind_and_name(*node, src)?;
            let key = format!("{}:{name}", key_prefix(kind));
            units.push(UnitSpec {
                kind,
                name,
                key,
                name_span,
                receiver,
                syntactic_end: end_line(*node),
            });
        }

        partition::build_decls(
            src,
            HeaderSpec {
                name: header_name,
                syntactic_end: header_syntactic_end,
            },
            units,
        )
    }

    fn member_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        crate::member::find(&PARSER, &MEMBERS, src, line, character)
    }
}

/// The node kinds inside which an `ERROR`/`MISSING` node is tolerated —
/// see this module's doc ("Syntax errors").
const BODY_KINDS: &[&str] = &["block", "expression_list"];

/// Whether every `ERROR`/`MISSING` node under `node` sits inside one of the
/// [`BODY_KINDS`] without swallowing a declaration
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
            if !in_body
                || is_missing_close_brace(node)
                || is_named_func_literal_error(node)
                || swallows_a_declaration(node, src)
            {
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

/// A missing `}` means a block was never closed: the grammar then reads the
/// declarations after it as function literals inside that block, each as
/// an `ERROR` of one identifier, so they would fold into the unit silently
/// (the text check in [`swallows_a_declaration`] sees nothing on later lines).
fn is_missing_close_brace(node: Node) -> bool {
    node.is_missing() && node.kind() == "}"
}

/// An `ERROR` directly under a `func_literal`: a function literal has no
/// name, so the grammar read `func Name(` — a declaration — as one, after a
/// composite literal that was never closed. The error is a single
/// identifier, which [`swallows_a_declaration`] cannot see.
fn is_named_func_literal_error(node: Node) -> bool {
    node.is_error() && node.parent().is_some_and(|p| p.kind() == "func_literal")
}

/// Keywords that start a top-level declaration.
const DECL_KEYWORDS: &[&str] = &["func", "type", "var", "const", "import", "package"];

/// Whether an error node inside a body covers text in which a line starts
/// with a declaration (any line after the first, or the first too when the
/// node begins its line) — the grammar misread something and kept going
/// past the end of the body, so the boundaries after it can't be trusted
/// (a later function would be swallowed into this unit). A local
/// `var` / `const` / `type` inside a multi-line misread counts too: erring
/// on the safe side.
fn swallows_a_declaration(node: Node, src: &[u8]) -> bool {
    let Ok(t) = node.utf8_text(src) else {
        return true;
    };
    // An error that begins a line can itself be a swallowed declaration
    // (`func (t T) M() {`, kept as a one-line `ERROR`).
    let starts_line = src[..node.start_byte()]
        .iter()
        .rev()
        .take_while(|&&b| b != b'\n')
        .all(|b| b.is_ascii_whitespace());
    t.lines()
        .enumerate()
        .any(|(i, l)| (i > 0 || starts_line) && starts_with_declaration(l))
}

fn starts_with_declaration(line: &str) -> bool {
    let rest = line.trim_start();
    let word_len = rest
        .find(|c: char| !(c.is_alphanumeric() || c == '_'))
        .unwrap_or(rest.len());
    DECL_KEYWORDS.contains(&&rest[..word_len])
        && rest[word_len..]
            .chars()
            .next()
            .is_none_or(|c| c.is_whitespace() || c == '(')
}

fn is_decl_kind(kind: &str) -> bool {
    matches!(
        kind,
        "function_declaration"
            | "method_declaration"
            | "type_declaration"
            | "const_declaration"
            | "var_declaration"
    )
}

fn key_prefix(kind: DeclKind) -> &'static str {
    match kind {
        DeclKind::Header => "header",
        DeclKind::Func => "func",
        DeclKind::Method => "method",
        DeclKind::Type => "type",
        DeclKind::Const => "const",
        DeclKind::Var => "var",
        // `GoLanguage::decls` never actually produces any of the arms
        // below (they belong to `markdown::MarkdownLanguage` or
        // `typescript`), so they're unreachable in practice — but
        // `DeclKind` is a cross-language enum, and a panic is the wrong
        // default for a library to reach for on a value some OTHER module
        // legitimately produces: a non-panicking fallback keeps a caller
        // that (mis)matches `key_prefix` against the wrong language's
        // decls degraded rather than crashed.
        DeclKind::Section => {
            debug_assert!(false, "Go never produces a DeclKind::Section");
            "section"
        }
        DeclKind::Class => {
            debug_assert!(false, "Go never produces a DeclKind::Class");
            "class"
        }
        DeclKind::Interface => {
            debug_assert!(false, "Go never produces a DeclKind::Interface");
            "interface"
        }
        DeclKind::Enum => {
            debug_assert!(false, "Go never produces a DeclKind::Enum");
            "enum"
        }
        DeclKind::Namespace => {
            debug_assert!(false, "Go never produces a DeclKind::Namespace");
            "namespace"
        }
        DeclKind::Stmt => {
            debug_assert!(false, "Go never produces a DeclKind::Stmt");
            "stmt"
        }
        DeclKind::Struct => {
            debug_assert!(false, "Go never produces a DeclKind::Struct");
            "struct"
        }
        DeclKind::Trait => {
            debug_assert!(false, "Go never produces a DeclKind::Trait");
            "trait"
        }
        DeclKind::Impl => {
            debug_assert!(false, "Go never produces a DeclKind::Impl");
            "impl"
        }
        DeclKind::Macro => {
            debug_assert!(false, "Go never produces a DeclKind::Macro");
            "macro"
        }
        DeclKind::Mod => {
            debug_assert!(false, "Go never produces a DeclKind::Mod");
            "mod"
        }
        DeclKind::Use => {
            debug_assert!(false, "Go never produces a DeclKind::Use");
            "use"
        }
        DeclKind::Protocol => {
            debug_assert!(false, "Go never produces a DeclKind::Protocol");
            "protocol"
        }
        DeclKind::Extension => {
            debug_assert!(false, "Go never produces a DeclKind::Extension");
            "extension"
        }
        DeclKind::Actor => {
            debug_assert!(false, "Go never produces a DeclKind::Actor");
            "actor"
        }
        DeclKind::Delegate => {
            debug_assert!(false, "Go never produces a DeclKind::Delegate");
            "delegate"
        }
        DeclKind::Property => {
            debug_assert!(false, "Go never produces a DeclKind::Property");
            "property"
        }
        DeclKind::Assign => {
            debug_assert!(false, "Go never produces a DeclKind::Assign");
            "assign"
        }
        DeclKind::Module => {
            debug_assert!(false, "Go never produces a DeclKind::Module");
            "module"
        }
        DeclKind::Union => {
            debug_assert!(false, "Go never produces a DeclKind::Union");
            "union"
        }
        DeclKind::Define => {
            debug_assert!(false, "Go never produces a DeclKind::Define");
            "define"
        }
    }
}

/// 1-based last line of `node`'s span.
fn end_line(node: Node) -> u32 {
    node.end_position().row as u32 + 1
}

/// A declaration node's `field`, as a node rather than text — every caller
/// here immediately wants both the name's text (via [`text_of`]) and its
/// own position (via [`partition::name_span_of`]), so this is the one
/// lookup both are built from.
fn field_node<'a>(node: Node<'a>, field: &str) -> Option<Node<'a>> {
    node.child_by_field_name(field)
}

/// Returns the `(kind, name, name_span, receiver)` of a top-level declaration node.
/// `receiver` is the receiver type as written ([`receiver_as_written`]) for a
/// method and `None` for everything else.
/// `name_span` is `None` only for an empty grouped `type ()`/`const ()`/
/// `var ()` (no spec, hence no name node) — see [`Decl::name_span`]'s doc;
/// [`DeclKind::Header`] has no declaration node at all and is handled
/// separately in [`GoLanguage::decls`].
fn decl_kind_and_name(
    node: Node,
    src: &[u8],
) -> Result<(DeclKind, String, Option<NameSpan>, Option<String>), ParseError> {
    match node.kind() {
        "function_declaration" => {
            let name_node = field_node(node, "name").ok_or(ParseError)?;
            let name = text_of(name_node, src)?;
            Ok((
                DeclKind::Func,
                name,
                Some(partition::name_span_of(name_node, src)?),
                None,
            ))
        }
        "method_declaration" => {
            let receiver = node.child_by_field_name("receiver").ok_or(ParseError)?;
            let param = first_child_of_kind(receiver, "parameter_declaration").ok_or(ParseError)?;
            let ty = param.child_by_field_name("type").ok_or(ParseError)?;
            let base = receiver_base_name(ty, src)?;
            let written = receiver_as_written(ty, src)?;
            // The method's own name node (not the receiver) — a hover on
            // `Push` in `func (s *Stack[T]) Push(...)` must be suppressed,
            // but one on `s`/`Stack` (the receiver) must not.
            let name_node = field_node(node, "name").ok_or(ParseError)?;
            let name = text_of(name_node, src)?;
            Ok((
                DeclKind::Method,
                format!("{base}.{name}"),
                Some(partition::name_span_of(name_node, src)?),
                Some(written),
            ))
        }
        "type_declaration" => {
            // `type ()` is a legal (if useless) empty group: no spec at
            // all, so the name is empty rather than a parse error.
            let spec = first_descendant_of_kinds(node, &["type_spec", "type_alias"]);
            named_group_result(DeclKind::Type, spec, src)
        }
        "const_declaration" => {
            let spec = first_descendant_of_kinds(node, &["const_spec"]);
            named_group_result(DeclKind::Const, spec, src)
        }
        "var_declaration" => {
            let spec = first_descendant_of_kinds(node, &["var_spec"]);
            named_group_result(DeclKind::Var, spec, src)
        }
        other => unreachable!("decl_kind_and_name called on non-declaration node {other:?}"),
    }
}

/// The shared tail of `type`/`const`/`var`'s `decl_kind_and_name` arms:
/// `spec` is the first spec node (`None` for an empty group), whose `name`
/// field is this declaration's name and name span alike.
fn named_group_result(
    kind: DeclKind,
    spec: Option<Node>,
    src: &[u8],
) -> Result<(DeclKind, String, Option<NameSpan>, Option<String>), ParseError> {
    match spec.and_then(|s| field_node(s, "name")) {
        Some(name_node) => Ok((
            kind,
            text_of(name_node, src)?,
            Some(partition::name_span_of(name_node, src)?),
            None,
        )),
        None => Ok((kind, String::new(), None, None)),
    }
}

fn text_of(node: Node, src: &[u8]) -> Result<String, ParseError> {
    node.utf8_text(src)
        .map(str::to_string)
        .map_err(|_| ParseError)
}

/// The receiver's base type name, with any `*`, generic type arguments,
/// and parentheses stripped: `T` for `(t T)`, `(t *T)`, `(s Stack[T])`,
/// `(s *Stack[T])`, and even the unusual-but-legal `(t (*T))` alike.
fn receiver_base_name(ty: Node, src: &[u8]) -> Result<String, ParseError> {
    match ty.kind() {
        "pointer_type" | "parenthesized_type" => {
            let inner = first_code_child(ty).ok_or(ParseError)?;
            receiver_base_name(inner, src)
        }
        "generic_type" => {
            let inner = ty.child_by_field_name("type").ok_or(ParseError)?;
            receiver_base_name(inner, src)
        }
        _ => ty
            .utf8_text(src)
            .map(str::to_string)
            .map_err(|_| ParseError),
    }
}

/// The receiver's type as written, built from the syntax tree: `*T`, `T`,
/// `*Stack[T]`, `Map[K, V]`. Parentheses (`(*T)`) are dropped and type
/// arguments are joined with `, ` whatever the source spacing was; any
/// other node is kept as its source text.
fn receiver_as_written(ty: Node, src: &[u8]) -> Result<String, ParseError> {
    match ty.kind() {
        "pointer_type" => {
            let inner = first_code_child(ty).ok_or(ParseError)?;
            Ok(format!("*{}", receiver_as_written(inner, src)?))
        }
        "parenthesized_type" => {
            let inner = first_code_child(ty).ok_or(ParseError)?;
            receiver_as_written(inner, src)
        }
        "generic_type" => {
            let inner = ty.child_by_field_name("type").ok_or(ParseError)?;
            let args = ty.child_by_field_name("type_arguments").ok_or(ParseError)?;
            let parts = code_children(args)
                .into_iter()
                .map(|a| receiver_as_written(a, src))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(format!(
                "{}[{}]",
                receiver_as_written(inner, src)?,
                parts.join(", ")
            ))
        }
        // A type argument is wrapped in a `type_elem`; unwrap the plain
        // single-type case and keep anything else (a union) as text.
        "type_elem" if non_extra_child_count(ty) == 1 => {
            receiver_as_written(first_code_child(ty).ok_or(ParseError)?, src)
        }
        _ => text_of(ty, src),
    }
}

/// Named children of `node` without comments (tree-sitter extras, which can
/// sit anywhere, e.g. `* /*c*/ T`).
fn code_children(node: Node) -> Vec<Node> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .filter(|n| !n.is_extra())
        .collect()
}

/// The first named child of `node` that is not a comment.
fn first_code_child(node: Node) -> Option<Node> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).find(|n| !n.is_extra())
}

/// Children of `node` other than comments; anonymous ones (`|` etc.) count.
fn non_extra_child_count(node: Node) -> usize {
    let mut cursor = node.walk();
    node.children(&mut cursor).filter(|n| !n.is_extra()).count()
}

fn first_child_of_kind<'a>(node: Node<'a>, kind: &str) -> Option<Node<'a>> {
    let mut cursor = node.walk();
    node.children(&mut cursor).find(|c| c.kind() == kind)
}

// `first_descendant_of_kinds` (shared, in `partition`) finds the first spec
// of a (possibly grouped) `type`/`const`/`var` declaration: since the target
// spec kind is always a direct child of the declaration node (or, for `var (
// ... )`, a direct child of a `var_spec_list` that is itself a direct
// child), it returns as soon as a match is found at the shallowest level and
// never descends into a spec's own value expression (which could itself
// contain a local declaration of the same kind, e.g. `var f = func() { var x
// = 1 }`).

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match GoLanguage.decls(src.as_bytes()) {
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

    /// Property: the decls returned for any source are sorted, contiguous,
    /// gap-free, start at line 1, and end at the file's line count.
    fn assert_partitions(decls: &[Decl], line_count: u32) {
        assert!(!decls.is_empty(), "must have at least a header");
        assert_eq!(decls[0].kind, DeclKind::Header);
        assert_eq!(decls[0].start_line, 1, "first unit must start at line 1");
        for d in decls {
            assert!(
                d.start_line <= d.end_line,
                "unit {:?} has start_line > end_line",
                d.key
            );
        }
        for pair in decls.windows(2) {
            let [a, b] = pair else { unreachable!() };
            assert_eq!(
                b.start_line,
                a.end_line + 1,
                "gap or overlap between {:?} (ends {}) and {:?} (starts {})",
                a.key,
                a.end_line,
                b.key,
                b.start_line
            );
        }
        assert_eq!(
            decls.last().unwrap().end_line,
            line_count,
            "last unit must end at the file's line count"
        );
    }

    fn line_count(src: &str) -> u32 {
        partition::line_starts(src.as_bytes()).len() as u32
    }

    const TYPICAL: &str = "// Package foo does things.\npackage foo\n\nimport (\n\t\"fmt\"\n)\n\n// Foo does a thing.\nfunc Foo() {\n\tfmt.Println(\"hi\")\n}\n\n// Stack is a generic stack.\ntype Stack[T any] struct {\n\titems []T\n}\n\n// Push adds to the stack.\nfunc (s *Stack[T]) Push(v T) {\n\ts.items = append(s.items, v)\n}\n\nconst (\n\ta = 1\n\tb = 2\n)\n\nvar (\n\tx = 1\n\ty = 2\n)\n";

    #[test]
    fn typical_file_units_and_keys() {
        let d = decls(TYPICAL);
        let kinds_keys: Vec<(DeclKind, &str)> =
            d.iter().map(|x| (x.kind, x.key.as_str())).collect();
        assert_eq!(
            kinds_keys,
            vec![
                (DeclKind::Header, "header"),
                (DeclKind::Func, "func:Foo"),
                (DeclKind::Type, "type:Stack"),
                (DeclKind::Method, "method:Stack.Push"),
                (DeclKind::Const, "const:a"),
                (DeclKind::Var, "var:x"),
            ]
        );
        assert_eq!(find(&d, "header").name, "package foo");
        assert_partitions(&d, line_count(TYPICAL));
    }

    #[test]
    fn header_ends_at_last_import_leading_comment_goes_to_next_decl() {
        let d = decls(TYPICAL);
        let header = find(&d, "header");
        // Header covers through the closing `)` of the import block
        // (line 6) plus the blank line right after it (line 7, now the
        // header's own trailing blank); the doc comment on line 8 still
        // belongs to `Foo`, since a comment is never blank.
        assert_eq!(header.end_line, 7);
        let foo = find(&d, "func:Foo");
        assert_eq!(foo.start_line, 8);
        assert_eq!(foo.end_line, 12);
    }

    #[test]
    fn method_with_pointer_receiver_and_generic_type() {
        let d = decls(TYPICAL);
        let push = find(&d, "method:Stack.Push");
        assert_eq!(push.name, "Stack.Push");
    }

    #[test]
    fn name_span_for_a_plain_function() {
        let src = "package foo\n\nfunc Foo() {}\n";
        let d = decls(src);
        let f = find(&d, "func:Foo");
        let span = f.name_span.expect("name_span");
        let line = "func Foo() {}";
        let start = line.find("Foo").unwrap();
        assert_eq!(span.line, 3);
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, start + "Foo".chars().count());
    }

    #[test]
    fn receiver_is_the_type_as_written_for_a_method_only() {
        let recv = |src: &str, key: &str| find(&decls(src), key).receiver.clone();
        let cases = [
            ("func (t *T) F() {}", "*T"),
            ("func (t T) F() {}", "T"),
            ("func (*T) F() {}", "*T"),
            ("func (T) F() {}", "T"),
            ("func (t (*T)) F() {}", "*T"),
            ("func (s *Stack[T]) F() {}", "*Stack[T]"),
            ("func (m Map[K, V]) F() {}", "Map[K, V]"),
            ("func (m Map[K,V]) F() {}", "Map[K, V]"),
            ("func (m *Map[K,   V]) F() {}", "*Map[K, V]"),
            ("func (t *(T)) F() {}", "*T"),
            ("func (s (*Stack[T])) F() {}", "*Stack[T]"),
            ("func (s Stack[ T ]) F() {}", "Stack[T]"),
        ];
        for (body, want) in cases {
            let src = format!("package foo\n\n{body}\n");
            let d = decls(&src);
            let m = d.iter().find(|x| x.kind == DeclKind::Method).expect(body);
            assert_eq!(m.receiver.as_deref(), Some(want), "{body}");
            // name / key stay stripped.
            assert!(m.key.ends_with(".F"), "{}", m.key);
            assert!(!m.name.contains(['*', '[']), "{}", m.name);
        }
        let src = "package foo\n\nfunc F() {}\n\ntype T struct{}\n\nconst C = 1\n\nvar V = 2\n";
        assert_eq!(recv(src, "func:F"), None);
        assert_eq!(recv(src, "type:T"), None);
        assert_eq!(recv(src, "const:C"), None);
        assert_eq!(recv(src, "var:V"), None);
        assert_eq!(recv(src, "header"), None);
    }

    #[test]
    fn comments_in_receivers_and_package_clauses_are_skipped() {
        let cases = [
            ("func (t * /*c*/ T) F() {}", "T.F", "*T"),
            ("func (t ( /*c*/ *T)) F() {}", "T.F", "*T"),
            ("func (m M[K /*c*/, V]) G() {}", "M.G", "M[K, V]"),
            ("func (m M[K, V /*c*/]) G() {}", "M.G", "M[K, V]"),
            ("func (m *M[ /*c*/ K, V]) H() {}", "M.H", "*M[K, V]"),
            ("func (t /*c*/ T) I() {}", "T.I", "T"),
            ("func (t *T /*c*/) J() {}", "T.J", "*T"),
            ("func (t *\n// c\nT) F() {}", "T.F", "*T"),
            ("func (m M /*c*/ [K, V]) G() {}", "M.G", "M[K, V]"),
            ("func (t ( ( /*c*/ T))) F() {}", "T.F", "T"),
        ];
        for (body, name, recv) in cases {
            let src = format!("package foo\n\n{body}\n");
            let d = decls(&src);
            let m = d.iter().find(|x| x.kind == DeclKind::Method).expect(body);
            assert_eq!(m.name, name, "{body}");
            assert_eq!(m.key, format!("method:{name}"), "{body}");
            assert_eq!(m.receiver.as_deref(), Some(recv), "{body}");
        }
        let d = decls("package /*c*/ p\n\nfunc F() {}\n");
        assert_eq!(find(&d, "header").name, "package p");
    }

    #[test]
    fn name_span_for_a_method_covers_only_the_method_name() {
        // The receiver's own identifiers (`t`, `T`) both sit earlier on the
        // line than `Push`; the span must land on `Push` alone.
        let src = "package foo\n\ntype T struct{}\n\nfunc (t *T) Push(v int) {}\n";
        let d = decls(src);
        let m = find(&d, "method:T.Push");
        let span = m.name_span.expect("name_span");
        let line = "func (t *T) Push(v int) {}";
        let start = line.find("Push").unwrap();
        assert_eq!(span.line, 5);
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, start + "Push".chars().count());
        assert!(
            span.start_char > line.find('T').unwrap(),
            "span must not cover the receiver"
        );
    }

    #[test]
    fn name_span_for_a_grouped_const_points_at_the_first_specs_name() {
        let src = "package foo\n\nconst (\n\ta = 1\n\tb = 2\n)\n";
        let d = decls(src);
        let c = find(&d, "const:a");
        let span = c.name_span.expect("name_span");
        let line = "\ta = 1";
        let start = line.find('a').unwrap();
        assert_eq!(span.line, 4);
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, start + 1);
    }

    #[test]
    fn name_span_for_a_one_liner_covers_only_the_declarations_own_name() {
        // `Foo` appears twice on this line: the declaration's own name,
        // and the recursive call inside its body. The span must cover only
        // the former.
        let src = "package foo\n\nfunc Foo() int { return Foo() }\n";
        let d = decls(src);
        let f = find(&d, "func:Foo");
        let span = f.name_span.expect("name_span");
        let line = "func Foo() int { return Foo() }";
        let decl_name_start = line.find("Foo").unwrap();
        let call_start = line.rfind("Foo").unwrap();
        assert_ne!(
            decl_name_start, call_start,
            "fixture must have two occurrences"
        );
        assert_eq!(span.line, 3);
        assert_eq!(span.start_char, decl_name_start);
        assert_eq!(span.end_char, decl_name_start + "Foo".chars().count());
        assert!(
            span.end_char <= call_start,
            "must not reach the recursive call"
        );
    }

    #[test]
    fn name_span_counts_chars_not_bytes_for_a_multibyte_name() {
        let src = "package foo\n\nfunc 日本語() {}\n";
        let d = decls(src);
        let f = find(&d, "func:日本語");
        let span = f.name_span.expect("name_span");
        assert_eq!(span.line, 3);
        // "func " is 5 chars; the multibyte name follows immediately.
        assert_eq!(span.start_char, 5);
        assert_eq!(span.end_char, 5 + "日本語".chars().count());
    }

    #[test]
    fn header_has_no_name_span() {
        let d = decls(TYPICAL);
        assert_eq!(find(&d, "header").name_span, None);
    }

    #[test]
    fn plain_pointer_and_value_receivers_strip_star() {
        let src =
            "package foo\n\ntype T struct{}\n\nfunc (t T) Value() {}\n\nfunc (t *T) Pointer() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "method:T.Value").name, "T.Value");
        assert_eq!(find(&d, "method:T.Pointer").name, "T.Pointer");
    }

    #[test]
    fn unnamed_receiver_still_resolves_base_type() {
        let src = "package foo\n\ntype T struct{}\n\nfunc (T) NoName() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "method:T.NoName").name, "T.NoName");
    }

    #[test]
    fn grouped_const_and_var_are_single_units_named_after_first_spec() {
        let src = "package foo\n\nconst (\n\ta = 1\n\tb = 2\n)\n\nvar (\n\tx = 1\n\ty = 2\n)\n";
        let d = decls(src);
        let c = find(&d, "const:a");
        // The blank line before `const (` (line 2) belongs to the header
        // now (its own trailing blank); the blank line after the closing
        // `)` (line 7) belongs to the const group instead.
        assert_eq!(c.start_line, 3);
        assert_eq!(c.end_line, 7);
        let v = find(&d, "var:x");
        assert_eq!(v.start_line, 8);
        assert_eq!(v.end_line, 11);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn grouped_type_and_const_with_multiple_names_per_spec() {
        let src = "package foo\n\ntype (\n\tA int\n\tB struct{}\n)\n\nconst (\n\ta, b = 1, 2\n\tc    = 3\n)\n";
        let d = decls(src);
        assert_eq!(find(&d, "type:A").name, "A");
        // `const a, b = 1, 2`: key uses the first identifier.
        assert_eq!(find(&d, "const:a").name, "a");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn header_only_file_package_and_imports_no_decls() {
        let src = "package foo\n\nimport (\n\t\"fmt\"\n\t\"os\"\n)\n";
        let d = decls(src);
        assert_eq!(d.len(), 1);
        let h = &d[0];
        assert_eq!(h.kind, DeclKind::Header);
        assert_eq!(h.start_line, 1);
        assert_eq!(h.end_line, line_count(src));
        assert_eq!(h.name, "package foo");
    }

    #[test]
    fn empty_file_is_a_single_header_unit() {
        let d = decls("");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].start_line, 1);
        assert_eq!(d[0].end_line, 1);
        assert_eq!(d[0].name, "package");
    }

    #[test]
    fn file_with_no_imports_header_ends_at_package_clause() {
        let src = "package foo\n\nfunc Foo() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        // The blank line after the package clause (line 2) belongs to
        // the header now, not to `Foo`.
        assert_eq!(h.end_line, 2);
        let f = find(&d, "func:Foo");
        assert_eq!(f.start_line, 3);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn duplicate_keys_get_numbered_suffixes() {
        // Illegal Go (method `Foo` declared twice on `T`), but tree-sitter
        // doesn't type-check, so this parses cleanly and exercises the
        // collision-suffix rule.
        let src = "package foo\n\ntype T struct{}\n\nfunc (t T) Foo() {}\n\nfunc (t *T) Foo() {}\n";
        let d = decls(src);
        // Blank lines belong to the preceding decl now, so each unit
        // starts right at its own line, with no leading blank.
        assert_eq!(find(&d, "method:T.Foo").start_line, 5);
        assert_eq!(find(&d, "method:T.Foo#2").start_line, 7);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn trailing_comment_after_last_decl_extends_its_unit() {
        let src = "package foo\n\nfunc Foo() {}\n\n// trailing note\n";
        let d = decls(src);
        let f = find(&d, "func:Foo");
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn blank_line_after_a_decl_belongs_to_it_not_the_next() {
        // The reported case: inserting `func A` mid-file must not make
        // the untouched `const V` below it absorb the separating blank.
        let src = "package foo\n\nfunc A() {}\n\nconst V = 1\n";
        let d = decls(src);
        let a = find(&d, "func:A");
        assert_eq!(a.start_line, 3);
        assert_eq!(a.end_line, 4, "trailing blank line belongs to func:A");
        let v = find(&d, "const:V");
        assert_eq!(v.start_line, 5);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn run_of_multiple_blank_lines_after_a_decl_all_belong_to_it() {
        let src = "package foo\n\nfunc A() {}\n\n\nconst V = 1\n";
        let d = decls(src);
        let a = find(&d, "func:A");
        assert_eq!(a.end_line, 5, "both blank lines belong to func:A");
        let v = find(&d, "const:V");
        assert_eq!(v.start_line, 6);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn whitespace_only_separator_counts_as_blank_but_still_changes_the_hash() {
        // `Decl::hash` hashes exact bytes (no trimming), but a
        // whitespace-only line still *counts* as blank for boundary
        // placement — so the two sources partition identically...
        let empty_sep = "package foo\n\nfunc A() {}\n\nconst V = 1\n";
        let whitespace_sep = "package foo\n\nfunc A() {}\n   \nconst V = 1\n";
        let d1 = decls(empty_sep);
        let d2 = decls(whitespace_sep);
        let a1 = find(&d1, "func:A");
        let a2 = find(&d2, "func:A");
        assert_eq!(a1.start_line, a2.start_line);
        assert_eq!(a1.end_line, a2.end_line);
        // Pin the actual value too, not just that the two agree — so a
        // regression that shifted both identically (e.g. dropping the
        // header's own trailing-blank absorption) would still be caught.
        assert_eq!(a1.end_line, 4);
        // ...but hash different bytes, since the separating line's own
        // content is part of `func:A`'s unit in both cases.
        assert_ne!(
            a1.hash, a2.hash,
            "same range, different bytes must hash differently"
        );
        assert_partitions(&d1, line_count(empty_sep));
        assert_partitions(&d2, line_count(whitespace_sep));
    }

    #[test]
    fn header_absorbs_all_blank_lines_after_the_last_import() {
        let src = "package foo\n\nimport (\n\t\"fmt\"\n)\n\n\nfunc Foo() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 7);
        let f = find(&d, "func:Foo");
        assert_eq!(f.start_line, 8);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn header_absorbs_all_blank_lines_after_a_bare_package_clause() {
        let src = "package foo\n\n\nfunc Foo() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 3);
        let f = find(&d, "func:Foo");
        assert_eq!(f.start_line, 4);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn comment_with_no_blank_line_before_it_still_belongs_to_the_following_decl() {
        let src = "package foo\n\nfunc A() {\n}\n// doc\nfunc B() {}\n";
        let d = decls(src);
        let a = find(&d, "func:A");
        assert_eq!(a.end_line, 4, "no blank line to extend over");
        let b = find(&d, "func:B");
        assert_eq!(b.start_line, 5, "comment belongs to the following decl");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn last_decl_followed_by_blanks_then_comment_then_blanks_all_belong_to_it() {
        let src = "package foo\n\nfunc Foo() {}\n\n// trailing\n\n";
        let d = decls(src);
        let f = find(&d, "func:Foo");
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn package_clause_with_only_trailing_blank_lines_is_a_single_header_unit() {
        let src = "package foo\n\n\n";
        let d = decls(src);
        assert_eq!(d.len(), 1);
        let h = &d[0];
        assert_eq!(h.kind, DeclKind::Header);
        assert_eq!(h.start_line, 1);
        assert_eq!(h.end_line, 3);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn hash_matches_blake3_of_exact_unit_bytes_and_changes_with_comment() {
        let src = "package foo\n\n// doc\nfunc Foo() {}\n";
        let d = decls(src);
        let f = find(&d, "func:Foo");
        let starts = partition::line_starts(src.as_bytes());
        let bytes =
            partition::unit_bytes(src.as_bytes(), &starts, f.start_line, f.end_line).unwrap();
        assert_eq!(f.hash, blake3::hash(bytes).to_hex().to_string());

        let src2 = "package foo\n\n// doc changed\nfunc Foo() {}\n";
        let d2 = decls(src2);
        let f2 = find(&d2, "func:Foo");
        assert_ne!(
            f.hash, f2.hash,
            "comment-only change inside the unit must change its hash"
        );

        // The header (unaffected) keeps its hash.
        assert_eq!(find(&d, "header").hash, find(&d2, "header").hash);
    }

    #[test]
    fn crlf_input_still_partitions_correctly() {
        let src = "package foo\r\n\r\nfunc Foo() {\r\n}\r\n\r\nfunc Bar() {\r\n}\r\n";
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        // Blank lines belong to the preceding decl now (a lone `\r`
        // before the CRLF still counts as blank), so each unit starts
        // right at its own line.
        assert_eq!(find(&d, "func:Foo").start_line, 3);
        assert_eq!(find(&d, "func:Bar").start_line, 6);
    }

    #[test]
    fn syntax_error_yields_parse_error() {
        let src = "package foo\n\nfunc Foo( {\n";
        let err = GoLanguage.decls(src.as_bytes()).unwrap_err();
        assert_eq!(err, ParseError);
        assert_eq!(outline("bad.go", src.as_bytes()), Outline::ParseError);
    }

    #[test]
    fn non_utf8_input_yields_parse_error() {
        // Built at runtime (not as a byte-string literal) so the invalid
        // UTF-8 bytes aren't caught by `invalid_from_utf8` at compile time.
        let mut src = b"package foo\n\nfunc Foo() { ".to_vec();
        src.push(0xff);
        src.push(0xfe);
        src.extend_from_slice(b" }\n");
        assert!(std::str::from_utf8(&src).is_err());
        let err = GoLanguage.decls(&src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn nul_byte_input_yields_parse_error() {
        let src = b"package foo\n\0\n";
        let err = GoLanguage.decls(src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn declaration_before_package_clause_is_parse_error() {
        // `func A` precedes `package foo`. tree-sitter-go's grammar is a
        // flat, unordered repeat, so this parses with `has_error() ==
        // false`, but it is not valid Go and has no well-defined header.
        let src = "func A() {}\npackage foo\n";
        assert_eq!(GoLanguage.decls(src.as_bytes()).unwrap_err(), ParseError);
    }

    #[test]
    fn declaration_with_no_package_clause_at_all_is_parse_error() {
        let src = "func A() {}\n";
        assert_eq!(GoLanguage.decls(src.as_bytes()).unwrap_err(), ParseError);
    }

    #[test]
    fn import_after_a_declaration_is_parse_error() {
        // Regression: previously picked the *last* `import_declaration`
        // anywhere in the file regardless of position, producing an
        // inverted range and panicking in `unit_bytes`.
        let src = "package foo\n\nfunc A() {}\n\nimport \"fmt\"\n";
        assert_eq!(GoLanguage.decls(src.as_bytes()).unwrap_err(), ParseError);
    }

    #[test]
    fn declaration_sandwiched_between_package_and_a_later_import_is_parse_error() {
        let src = "package foo\n\nfunc A() {}\n\nimport \"fmt\"\n\nfunc B() {}\n";
        assert_eq!(GoLanguage.decls(src.as_bytes()).unwrap_err(), ParseError);
    }

    #[test]
    fn two_declarations_packed_onto_one_line_is_still_a_parse_error() {
        // `func A(){}; func B(){}` both sit on line 2: tree-sitter parses
        // this cleanly (`has_error() == false`), giving both declaration
        // nodes the same `end_line`. `func:A` claims line 2 for itself
        // (nothing follows it to extend a blank run into, since line 2 is
        // not blank), so `func:B` is left with `start = 3 > end = 2` — an
        // inverted range `unit_bytes` rejects. This is true under both the
        // old (leading-blank) and new (trailing-blank) boundary arithmetic,
        // since no blank line is involved at all; pinned here explicitly
        // now that two independent pieces of arithmetic (the blank-run
        // extension and `unit_bytes`'s guard) have to agree on it.
        let src = b"package foo\nfunc A(){}; func B(){}\n";
        assert_eq!(GoLanguage.decls(src).unwrap_err(), ParseError);
    }

    #[test]
    fn parenthesized_receiver_type_strips_parens() {
        let src = "package foo\n\ntype T struct{}\n\nfunc (t (*T)) M() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "method:T.M").name, "T.M");
    }

    #[test]
    fn empty_grouped_declarations_are_legal_with_empty_name() {
        // `type ()`, `const ()`, `var ()` are legal (if useless) Go.
        let src = "package foo\n\ntype ()\n\nconst ()\n\nvar ()\n";
        let d = decls(src);
        assert_eq!(find(&d, "type:").name, "");
        assert_eq!(find(&d, "const:").name, "");
        assert_eq!(find(&d, "var:").name, "");
        // No spec at all means no name node to point at.
        assert_eq!(find(&d, "type:").name_span, None);
        assert_eq!(find(&d, "const:").name_span, None);
        assert_eq!(find(&d, "var:").name_span, None);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn unsupported_extension_does_not_parse() {
        assert_eq!(outline("notes.txt", b"hello"), Outline::Unsupported);
    }

    #[test]
    fn partition_property_holds_for_all_fixtures() {
        for src in [
            TYPICAL,
            "",
            "package foo\n",
            "package foo\n\nfunc Foo() {}\n",
            "package foo\n\nfunc Foo() {}",
            "package foo\r\n\r\nfunc Foo() {\r\n}\r\n",
            // A blank run all the way to EOF: the only shape where the
            // blank-run extension and the `last_index` clamp both fire on
            // the same unit.
            "package foo\n\nfunc Foo() {}\n\n\n",
            // Whitespace-only blank lines, including one at EOF with no
            // trailing newline at all.
            "package foo\n  \t\nfunc Foo() {}\n\t\n",
            // Header-only file, with trailing blanks absorbed into it.
            "package foo\n\n\n",
        ] {
            let d = decls(src);
            assert_partitions(&d, line_count(src));
        }
    }

    // --- syntax errors ---

    fn is_parse_error(src: &str) -> bool {
        GoLanguage.decls(src.as_bytes()).is_err()
    }

    /// The text of every `ERROR` / `MISSING` node in `src`.
    fn error_texts(src: &str) -> Vec<String> {
        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .expect("parse");
        let mut out = Vec::new();
        let mut stack = vec![tree.root_node()];
        while let Some(n) = stack.pop() {
            if n.is_error() || n.is_missing() {
                out.push(n.utf8_text(src.as_bytes()).unwrap().to_string());
                continue;
            }
            let mut c = n.walk();
            stack.extend(n.children(&mut c));
        }
        out
    }

    fn range_of(d: &[Decl], key: &str) -> (u32, u32) {
        let x = find(d, key);
        (x.start_line, x.end_line)
    }

    #[test]
    fn new_expressions_in_bodies_keep_the_split() {
        for arg in ["\"x\"", "1", "f()"] {
            let src = format!(
                "package p\n\nfunc A() *int {{\n\tx := new({arg})\n\ty := 2\n\t_ = y\n\treturn x\n}}\n\nfunc B() {{}}\n"
            );
            assert!(!error_texts(&src).is_empty(), "no error for new({arg})");
            let d = decls(&src);
            assert_partitions(&d, line_count(&src));
            assert_eq!(range_of(&d, "func:A"), (3, 9), "new({arg})");
            assert_eq!(range_of(&d, "func:B"), (10, 10), "new({arg})");
        }
    }

    #[test]
    fn new_call_followed_by_statements_keeps_the_split() {
        let src =
            "package p\n\nfunc A() {\n\tx := new(f())\n\ty := 2\n\tg(x, y)\n}\n\nfunc B() {}\n";
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        assert_eq!(range_of(&d, "func:A"), (3, 8));
        assert_eq!(range_of(&d, "func:B"), (9, 9));
    }

    #[test]
    fn new_expressions_in_methods_and_literals_keep_the_split() {
        let src = "package p\n\ntype T struct{}\n\nfunc (t *T) M() {\n\tg := func() { _ = new(1) }\n\t_ = g\n}\n\nfunc B() {}\n";
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        assert_eq!(range_of(&d, "type:T"), (3, 4));
        assert_eq!(range_of(&d, "method:T.M"), (5, 9));
        assert_eq!(range_of(&d, "func:B"), (10, 10));
    }

    #[test]
    fn top_level_var_initializer_is_tolerated() {
        let src = "package p\n\nvar v = new(\"x\")\n\nconst c = 1\n\nfunc B() {}\n";
        assert!(!error_texts(src).is_empty());
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        assert_eq!(range_of(&d, "var:v"), (3, 4));
        assert_eq!(range_of(&d, "const:c"), (5, 6));
        assert_eq!(range_of(&d, "func:B"), (7, 7));
    }

    #[test]
    fn an_unclosed_block_is_a_parse_error() {
        // The tree is the same with or without the blank line: a
        // `MISSING "}"` inside the body of `A`, not a top-level error.
        let src = "package p\n\nfunc A() {\n\nfunc B() {}\n";
        assert!(!error_texts(src).is_empty());
        assert!(is_parse_error(src));
        // Without a trailing newline the unclosed `A` would silently swallow
        // `B` and `C` as function literals, if the missing `}` were tolerated.
        let src = "package p\n\nfunc A() {\n\nfunc B() {}\n\nfunc C() {}";
        assert!(is_parse_error(src));
        assert_eq!(outline("a.go", src.as_bytes()), Outline::ParseError);
    }

    #[test]
    fn a_top_level_error_is_a_parse_error() {
        let src = "package p\n\nvar v = new(\"x\"\n\nfunc B() {}\n";
        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .expect("parse");
        let root = tree.root_node();
        let mut c = root.walk();
        assert!(
            root.children(&mut c).any(|n| n.is_error()),
            "no top-level ERROR: {}",
            root.to_sexp()
        );
        assert!(is_parse_error(src));
    }

    #[test]
    fn declarations_swallowed_by_an_unclosed_literal_are_parse_errors() {
        for src in [
            "package p\n\nvar v = T{\n\nfunc B() {}\n\nfunc C() {}\n",
            "package p\n\nconst c = T{\n\nfunc B() {}\n\nfunc C() {}\n",
            "package p\n\nvar v = T{\n\tA: 1,\n\nfunc B() {}\n\nfunc C() {}\n\nfunc D() {}\n",
            "package p\n\nvar v = T{\n\nfunc (t T) M() {}\n\nfunc (t T) N() {}\n",
            "package p\n\nfunc A() {\n\tx := T{\n}\n\nfunc (t T) M() {}\n\nfunc (t T) N() {}\n",
            "package p\n\nfunc A() {\n\tx := T{\n\nfunc B() {}\n\nfunc C() {}\n}\n",
        ] {
            assert!(!error_texts(src).is_empty(), "no error in {src:?}");
            assert!(is_parse_error(src), "tolerated: {src:?}");
        }
    }

    #[test]
    fn a_named_func_literal_error_alone_is_a_parse_error() {
        // The only error is `ERROR "B"` under a `func_literal`: no
        // `MISSING "}"`, and no line starting with a declaration.
        let src = "package p\n\nvar v = T{\n\tA: 1,\n\nfunc B() {}\n}\n";
        let errors = error_texts(src);
        assert_eq!(errors, ["B"], "{errors:?}");
        assert!(is_parse_error(src));
    }

    #[test]
    fn top_level_new_of_a_call_is_a_parse_error() {
        // The `ERROR` lands directly under `var_spec`, not in an
        // `expression_list` (the price of erring on the safe side).
        let src = "package p\n\nvar v = new(f())\n\nfunc B() {}\n";
        assert!(!error_texts(src).is_empty());
        assert!(is_parse_error(src));
    }

    #[test]
    fn multi_line_new_of_a_composite_literal_is_a_parse_error() {
        // gofmt's layout: the grammar reads on to the end of the file and
        // leaves a `MISSING "}"` (the price of erring on the safe side).
        let src = "package p\n\nfunc A() {\n\tx := new(Config{\n\t\tName: \"a\",\n\t\tN: 1,\n\t})\n}\n\nfunc B() {}\n";
        assert!(!error_texts(src).is_empty());
        assert!(is_parse_error(src));
    }

    #[test]
    fn new_of_a_func_call_in_a_return_keeps_the_split() {
        let src = "package p\n\nfunc Seed() *int {\n\treturn new(func() int {\n\t\tvar y = 1\n\t\treturn y\n\t}())\n}\n\nfunc B() {}\n";
        let errors = error_texts(src);
        assert!(errors.len() >= 2, "{errors:?}");
        assert!(errors.iter().all(|t| t.lines().count() == 1), "{errors:?}");
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        assert_eq!(range_of(&d, "func:Seed"), (3, 9));
        assert_eq!(range_of(&d, "func:B"), (10, 10));
    }

    #[test]
    fn multi_line_error_swallowing_a_declaration_line_is_a_parse_error() {
        let src = "package p\n\nfunc A() {\n\tx := new(func() int {\n\t\tvar y = 1\n\t\treturn y\n\t}())\n\t_ = x\n}\n\nfunc B() {}\n";
        let errors = error_texts(src);
        assert!(
            errors.iter().any(|t| t
                .lines()
                .skip(1)
                .any(|l| l.trim_start().starts_with("var y"))),
            "no ERROR containing the var line: {errors:?}"
        );
        assert!(is_parse_error(src));
    }

    #[test]
    fn broken_parameter_list_is_a_parse_error() {
        let src = "package foo\n\nfunc Foo( {\n";
        assert!(is_parse_error(src));
    }

    #[test]
    fn starts_with_declaration_checks_the_first_word() {
        for yes in [
            "var x",
            "\tvar(",
            "func",
            "  func (t T) M()",
            "type T int",
            "const c = 1",
            "import \"x\"",
            "package p",
        ] {
            assert!(starts_with_declaration(yes), "{yes:?}");
        }
        for no in [
            "variable := 1",
            "types.X",
            "funcs()",
            "x := 1",
            "",
            "\t// var x",
            "var_x := 1",
            "func_()",
        ] {
            assert!(!starts_with_declaration(no), "{no:?}");
        }
    }

    #[test]
    fn member_span_works_in_files_with_new_expressions() {
        let src = "package p\n\ntype S struct {\n\tA int\n\tB string\n}\n\nfunc f() {\n\t_ = new(\"x\")\n}\n";
        assert!(!error_texts(src).is_empty());
        let at = |needle: &str| {
            let (i, l) = src
                .lines()
                .enumerate()
                .find_map(|(i, l)| l.find(needle).map(|c| (i, c)))
                .unwrap();
            crate::member_span("a.go", src.as_bytes(), i as u32 + 1, l)
        };
        assert_eq!(at("A int"), Some((4, 4)));
        assert_eq!(at("B string"), Some((5, 5)));
    }

    #[test]
    fn member_span_is_none_for_a_member_with_an_error() {
        let src = "package p\n\nvar (\n\ta = 1\n\tv = new(\"x\")\n\tb = 2\n)\n";
        assert!(!error_texts(src).is_empty());
        assert_eq!(crate::member_span("a.go", src.as_bytes(), 5, 1), None);
        assert_eq!(
            crate::member_span("a.go", src.as_bytes(), 4, 1),
            Some((4, 4))
        );
        assert_eq!(
            crate::member_span("a.go", src.as_bytes(), 6, 1),
            Some((6, 6))
        );
    }

    #[test]
    fn member_span_is_none_for_an_unclosed_block_and_top_level_errors() {
        // A `MISSING "}"` in a body.
        let src = "package p\n\ntype S struct {\n\tA int\n}\n\nfunc A() {\n\nfunc B() {}\n";
        assert_eq!(crate::member_span("a.go", src.as_bytes(), 4, 1), None);
        // An error at the top level.
        let src = "package p\n\ntype S struct {\n\tA int\n}\n\nvar v = new(\"x\"\n\nfunc B() {}\n";
        assert_eq!(crate::member_span("a.go", src.as_bytes(), 4, 1), None);
    }

    // --- deep trees ---

    /// Runs `outline` on a thread with a 2 MB stack (tokio's blocking
    /// threads have 2 MiB): a walk that recurses once per tree level dies
    /// there on a tree tens of thousands of levels deep.
    fn outline_on_small_stack(src: String) -> Outline {
        std::thread::Builder::new()
            .stack_size(2 << 20)
            .spawn(move || outline("Deep.go", src.as_bytes()))
            .unwrap()
            .join()
            .expect("outline must not overflow the stack or panic")
    }

    #[test]
    fn very_deep_broken_trees_do_not_overflow_the_stack() {
        let n = 50_000;
        let _ = outline_on_small_stack(format!(
            "package p\n\nfunc f() {{ {} x := ; {} }}\n",
            "if a {".repeat(n),
            "}".repeat(n)
        ));
        let _ = outline_on_small_stack(format!(
            "package p\n\nfunc f() {{ x := {}1 + ){} }}\n",
            "(".repeat(n),
            ")".repeat(n)
        ));
        let _ = outline_on_small_stack(format!(
            "package p\n\nvar v = {}new(1){}\n",
            "f(".repeat(n),
            ")".repeat(n)
        ));
    }
}
