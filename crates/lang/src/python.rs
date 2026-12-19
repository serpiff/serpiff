//! Python declaration extraction via `tree-sitter-python` (docs/design.md
//! §4, "Python", Issue #333).
//!
//! `.py` / `.pyi` (case-sensitive, see [`crate::is_python_path`]). The shape
//! follows [`csharp`](crate::csharp): a module splits into a `header` plus
//! one unit per top-level definition or statement, and a `class` splits into
//! a head unit plus one unit per method ([`class_units`]), recursively for
//! nested classes, with the outer name prefixed to every name and key
//! (`class:Outer.Inner`, `method:Outer.Inner.f`). Nothing inside a function
//! body is ever looked at (nested functions, classes and lambdas never
//! become units), and neither is the inside of a top-level `if` / `try` /
//! `with` / `for` / `while` / `match` (one `stmt` unit each).
//!
//! ## Units
//!
//! - `def` / `async def` (decorators included) is [`DeclKind::Func`]
//!   (`func:f`) at the top level and [`DeclKind::Method`] (`method:C.f`) in
//!   a class body. Consecutive ones with the same name, with no other unit
//!   between them, are **one** unit ([`push_unit`]): an `@overload` run plus
//!   its implementation, `@property` + `@x.setter`.
//! - A `class` is a [`DeclKind::Class`] head unit: from the decorators to
//!   just before the first method or nested class (docstring, class
//!   variables and annotations included), or the whole class when it has
//!   neither. The last unit of a class (method, or the last method of a
//!   nested class) runs to the end of the class, so anything after the last
//!   method belongs to it. Class-body statements after the first unit ride
//!   into the next one, as C# fields do.
//! - `X = 1`, `X: int = 1`, `X: int`, `X = Y = 1`, `a, b = …`, `X += 1`
//!   are [`DeclKind::Var`] (`var:X`, the first name on the left); the same
//!   with an attribute or a subscript on the left is [`DeclKind::Assign`]
//!   (`assign:Foo.bar`, `assign:os.environ["X"]`, whitespace removed).
//!   `type X = …` is [`DeclKind::Type`].
//! - Every other top-level statement is a [`DeclKind::Stmt`], keyed by
//!   [`stmt_key`].
//! - The header runs from the top to the last header item before the first
//!   `def` / `class` / compound statement that is not itself a header item
//!   ([`is_header_breaker`]). Header items: the module docstring, `from
//!   __future__`, `import` / `from … import`, a `try` made only of imports
//!   and `pass`, and `if TYPE_CHECKING:` (`typing.TYPE_CHECKING`) likewise
//!   ([`is_header_item`]). An `import` after the header ended is not a unit
//!   and rides into the next unit (the previous one, at the end of the file).
//!
//! ## Boundaries
//!
//! A unit starts right after the previous one ends ([`partition`]), so
//! decorators and the comments above a definition belong to it. The
//! tree-sitter-python grammar puts a comment indented like the body that
//! follows a block *inside* that block, so a unit's end is the end of the
//! last child that is not a comment ([`syntactic_end`]); the comment then
//! rides into the next unit like any other.
//!
//! ## Syntax errors
//!
//! An `ERROR` / `MISSING` node anywhere makes the file a [`ParseError`]
//! (no tolerance, as for Go).
//!
//! ## Same-line join
//!
//! A unit starting on the line the previous one syntactically ends on folds
//! into it ([`partition::merge_same_line`]): `X = 1; Y = 2`.
//!
//! ## Calls
//!
//! The call marks of the diff (docs/design.md §72, "Python の拾う呼び出し",
//! Issue #1276) read every `call` through [`python_call_name`]; unlike the
//! unit split, an `ERROR` elsewhere in the file does not stop them, and the
//! walk reads the inside of function bodies too (the unit split never does).

use std::cell::RefCell;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, RawUnit, UnitSpec, clamp_header_end, collapse_ws, end_line, field,
    first_descendant_of_kinds, maybe_span, merge_same_line, start_line, strip_whitespace, text,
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
        .set_language(&tree_sitter_python::LANGUAGE.into())
        .expect("tree-sitter-python grammar failed to load");
    parser
}

/// Rules for [`type_span`](crate::type_span): a `class_definition` (its range
/// excludes decorators, which belong to the wrapping `decorated_definition`).
const TYPES: crate::type_decl::TypeTable = crate::type_decl::TypeTable {
    kinds: &["class_definition"],
    name: crate::type_decl::name_field,
    tolerate_errors: None,
    end_line: python_class_end,
};

/// The last line of a class for [`type_span`](crate::type_span): the end of
/// the last token that is not a comment. tree-sitter-python puts a trailing
/// indented comment inside the class body (even inside the last method's
/// body), but the outline gives it to the next unit, so it is not the
/// class's.
fn python_class_end(node: Node) -> u32 {
    let mut cur = node;
    loop {
        let mut cursor = cur.walk();
        let last = cur
            .children(&mut cursor)
            .filter(|c| c.kind() != "comment" && c.end_byte() > c.start_byte())
            .last();
        match last {
            Some(c) => cur = c,
            None => return partition::end_line(cur),
        }
    }
}

/// The identifier naming what a Python `call` calls (docs/design.md §72):
/// `f` of `f()` (also `print()`, `Foo()`), `b` of `a.b()` / `super().m()`,
/// and the name under a subscript, `Box` of `Box[int](x)`, `m` of `m[k]()`.
/// A subscript with a literal or a slice among its indices (`h[0]()`) indexes
/// a collection, not a type, and is not named. Callees of any other shape
/// (`(f)()`, `f()()`) are not named.
fn python_call_name(node: Node) -> Option<Node> {
    if node.kind() != "call" {
        return None;
    }
    let mut callee = node.child_by_field_name("function")?;
    if callee.kind() == "subscript" {
        let mut cursor = callee.walk();
        let literal = callee
            .children_by_field_name("subscript", &mut cursor)
            .any(|i| is_literal_index(i));
        if literal {
            return None;
        }
        callee = callee.child_by_field_name("value")?;
    }
    match callee.kind() {
        "identifier" => Some(callee),
        "attribute" => callee.child_by_field_name("attribute"),
        _ => None,
    }
}

/// An index that cannot be a type argument: a literal (a negative number is a
/// `unary_operator` around one) or a slice.
fn is_literal_index(node: Node) -> bool {
    match node.kind() {
        "integer"
        | "float"
        | "string"
        | "concatenated_string"
        | "true"
        | "false"
        | "none"
        | "ellipsis"
        | "slice" => true,
        "unary_operator" => node
            .child_by_field_name("argument")
            .is_some_and(|a| matches!(a.kind(), "integer" | "float")),
        _ => false,
    }
}

/// [`crate::Language`] implementation for Python, backed by
/// `tree-sitter-python`.
pub struct PythonLanguage;

impl crate::Language for PythonLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_python::LANGUAGE.into())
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
            python_call_name,
        )
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        partition::validate_text(src)?;

        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .ok_or(ParseError)?;
        let root = tree.root_node();
        if root.kind() != "module" || root.has_error() {
            return Err(ParseError);
        }

        let mut cursor = root.walk();
        let children: Vec<Node> = root
            .named_children(&mut cursor)
            .filter(|c| c.kind() != "comment")
            .collect();
        let (header_end, raw_units) = module_units(&children, src)?;

        let raw_units = merge_same_line(raw_units);
        // A header item sharing its last line with the first unit
        // (`import os; X = 1`) leaves that line to the unit.
        let header_end = match (header_end, raw_units.first()) {
            (Some(end), Some(first)) => clamp_header_end(end, first.start_line),
            (end, _) => end,
        };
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

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        crate::type_decl::find(&PARSER, &TYPES, src, line, character)
    }
}

// --- boundaries ---

/// 1-based last line of `node`, not counting a trailing comment the grammar
/// put inside a block: follows the last child that is not a `comment` all the
/// way down, so the end of `def f():\n    x\n    # tail` is `x`'s line.
fn syntactic_end(node: Node) -> u32 {
    let mut node = node;
    loop {
        let mut cursor = node.walk();
        let last = node
            .children(&mut cursor)
            .filter(|c| c.kind() != "comment")
            .last();
        match last {
            Some(child) => node = child,
            None => return end_line(node),
        }
    }
}

fn raw_unit(
    kind: DeclKind,
    name: String,
    key: String,
    name_node: Option<Node>,
    node: Node,
    src: &[u8],
) -> RawUnit {
    RawUnit {
        kind,
        name,
        key,
        name_span: name_node.and_then(|n| maybe_span(n, src)),
        start_line: start_line(node),
        syntactic_end: syntactic_end(node),
        overload_suffix: None,
    }
}

/// Appends `unit`, folding it into the previous one when both are functions
/// (or both methods) of the same name: the run of same-name `def`s is one
/// unit, from the first `def` to the last.
fn push_unit(units: &mut Vec<RawUnit>, unit: RawUnit) {
    if matches!(unit.kind, DeclKind::Func | DeclKind::Method)
        && let Some(prev) = units.last_mut()
        && prev.kind == unit.kind
        && prev.key == unit.key
    {
        prev.syntactic_end = prev.syntactic_end.max(unit.syntactic_end);
        return;
    }
    units.push(unit);
}

// --- the module ---

/// Whether `node` ends the header's reach: a `def` / `class` (decorated or
/// not) or a compound statement that is not itself a header item.
fn is_header_breaker(node: Node, first: bool, src: &[u8]) -> bool {
    matches!(
        node.kind(),
        "function_definition"
            | "class_definition"
            | "decorated_definition"
            | "if_statement"
            | "try_statement"
            | "with_statement"
            | "for_statement"
            | "while_statement"
            | "match_statement"
    ) && !is_header_item(node, first, src)
}

/// The header's syntactic end, and the module's units in source order.
/// `children` are the module's named children without comments.
///
/// With a breaker, the header runs to the last header item (docstring,
/// imports, import-only `try` / `if TYPE_CHECKING:`) before the first
/// [`is_header_breaker`]; the assignments and simple statements between those
/// items are absorbed into it, so adding or removing an import before the
/// breaker does not change the `def` / `class` after it. Without a breaker
/// there is nothing to protect, so only the leading unbroken run of header
/// items is the header and the rest are ordinary units (later imports join
/// the next unit, and a later import-only `try` is a `stmt`).
fn module_units(children: &[Node], src: &[u8]) -> Result<(Option<u32>, Vec<RawUnit>), ParseError> {
    let breaker = children
        .iter()
        .enumerate()
        .position(|(i, &n)| is_header_breaker(n, i == 0, src));
    let last_item = match breaker {
        Some(breaker) => (0..breaker)
            .rev()
            .find(|&i| is_header_item(children[i], i == 0, src)),
        None => (0..children.len())
            .take_while(|&i| is_header_item(children[i], i == 0, src))
            .last(),
    };
    let header_end = last_item.map(|i| syntactic_end(children[i]));
    let mut units = Vec::new();
    for (i, &node) in children.iter().enumerate() {
        if last_item.is_some_and(|last| i <= last) || is_import(node) {
            continue;
        }
        classify(node, src, &mut units)?;
    }
    Ok((header_end, units))
}

fn is_import(node: Node) -> bool {
    matches!(
        node.kind(),
        "import_statement" | "import_from_statement" | "future_import_statement"
    )
}

/// Whether `node` belongs to the header when it comes before every unit.
fn is_header_item(node: Node, first: bool, src: &[u8]) -> bool {
    match node.kind() {
        _ if is_import(node) => true,
        "expression_statement" => first && is_docstring(node),
        "try_statement" => is_import_only(
            node,
            &[
                "except_clause",
                "except_group_clause",
                "else_clause",
                "finally_clause",
            ],
        ),
        "if_statement" => {
            let cond = field(node, "condition")
                .and_then(|c| text(c, src).ok())
                .map(|t| strip_whitespace(&t));
            matches!(
                cond.as_deref(),
                Some("TYPE_CHECKING" | "typing.TYPE_CHECKING")
            ) && is_import_only(node, &["else_clause"])
        }
        _ => false,
    }
}

fn is_docstring(node: Node) -> bool {
    node.named_child_count() == 1
        && node
            .named_child(0)
            .is_some_and(|c| matches!(c.kind(), "string" | "concatenated_string"))
}

/// Whether every block of a `try` / `if` statement (its body and the clauses
/// of the given kinds) holds only imports and `pass`, with at least one
/// import; any other child kind (an `elif_clause`) makes it false.
fn is_import_only(node: Node, clauses: &[&str]) -> bool {
    let mut has_import = false;
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "block" => {
                if !block_is_import_only(child, &mut has_import) {
                    return false;
                }
            }
            kind if clauses.contains(&kind) => {
                let mut inner = child.walk();
                for block in child
                    .named_children(&mut inner)
                    .filter(|c| c.kind() == "block")
                {
                    if !block_is_import_only(block, &mut has_import) {
                        return false;
                    }
                }
            }
            "elif_clause" => return false,
            _ => {}
        }
    }
    has_import
}

fn block_is_import_only(block: Node, has_import: &mut bool) -> bool {
    let mut cursor = block.walk();
    for stmt in block.named_children(&mut cursor) {
        match stmt.kind() {
            "comment" | "pass_statement" => {}
            _ if is_import(stmt) => *has_import = true,
            _ => return false,
        }
    }
    true
}

/// Pushes the unit(s) of one top-level statement.
fn classify(node: Node, src: &[u8], units: &mut Vec<RawUnit>) -> Result<(), ParseError> {
    let def = definition(node);
    match def.kind() {
        "function_definition" => {
            let name_node = field(def, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let key = format!("func:{name}");
            push_unit(
                units,
                raw_unit(DeclKind::Func, name, key, Some(name_node), node, src),
            );
        }
        "class_definition" => class_units(node, None, syntactic_end(node), src, units)?,
        "expression_statement" => expression_unit(node, src, units)?,
        "type_alias_statement" => {
            let name_node = node
                .named_child(0)
                .and_then(|left| first_descendant_of_kinds(left, &["identifier"]).or(Some(left)))
                .ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let key = format!("type:{name}");
            units.push(raw_unit(
                DeclKind::Type,
                name,
                key,
                Some(name_node),
                node,
                src,
            ));
        }
        _ => {
            let key = stmt_key(node, src)?;
            units.push(raw_unit(
                DeclKind::Stmt,
                key.clone(),
                format!("stmt:{key}"),
                None,
                node,
                src,
            ));
        }
    }
    Ok(())
}

/// The `def` / `class` under a `decorated_definition`, or `node` itself.
fn definition(node: Node) -> Node {
    if node.kind() == "decorated_definition" {
        field(node, "definition").unwrap_or(node)
    } else {
        node
    }
}

// --- classes ---

/// Whether a class body member is a unit of its own: a `def` or a nested
/// `class`.
fn is_member_unit(member: Node) -> bool {
    matches!(
        definition(member).kind(),
        "function_definition" | "class_definition"
    )
}

/// Splits the class `node` (possibly a `decorated_definition`) into a head
/// plus one unit per method / nested class. `prefix` is the enclosing class's
/// full name; `end` is the line the class's last unit must run to — the
/// class's own end, or the enclosing class's when this one is its last unit.
fn class_units(
    node: Node,
    prefix: Option<&str>,
    end: u32,
    src: &[u8],
    units: &mut Vec<RawUnit>,
) -> Result<(), ParseError> {
    let def = definition(node);
    let name_node = field(def, "name").ok_or(ParseError)?;
    let simple = text(name_node, src)?;
    let name = match prefix {
        Some(p) => format!("{p}.{simple}"),
        None => simple,
    };

    let body = field(def, "body").ok_or(ParseError)?;
    let mut cursor = body.walk();
    let members: Vec<Node> = body
        .named_children(&mut cursor)
        .filter(|m| m.kind() != "comment")
        .collect();
    let unit_idx: Vec<usize> = (0..members.len())
        .filter(|&i| is_member_unit(members[i]))
        .collect();

    let head_end = match unit_idx.first() {
        None => end,
        Some(&first) => {
            // The signature may span lines; its `:` ends it.
            let colon = def
                .children(&mut def.walk())
                .find(|c| c.kind() == ":")
                .map_or(0, end_line);
            let before = members[..first].last().map_or(0, |m| syntactic_end(*m));
            colon.max(before)
        }
    };
    units.push(RawUnit {
        kind: DeclKind::Class,
        name: name.clone(),
        key: format!("class:{name}"),
        name_span: maybe_span(name_node, src),
        start_line: start_line(node),
        syntactic_end: head_end,
        overload_suffix: None,
    });

    for (n, &i) in unit_idx.iter().enumerate() {
        let member = members[i];
        let unit_end = if n + 1 == unit_idx.len() {
            end
        } else {
            syntactic_end(member)
        };
        let def = definition(member);
        if def.kind() == "class_definition" {
            class_units(member, Some(&name), unit_end, src, units)?;
            continue;
        }
        let method_node = field(def, "name").ok_or(ParseError)?;
        let method = format!("{name}.{}", text(method_node, src)?);
        let mut unit = raw_unit(
            DeclKind::Method,
            method.clone(),
            format!("method:{method}"),
            Some(method_node),
            member,
            src,
        );
        unit.syntactic_end = unit_end;
        push_unit(units, unit);
    }
    Ok(())
}

// --- statements ---

/// The unit of an `expression_statement`: an assignment (`var` / `assign`),
/// or a `stmt` for a call or anything else.
fn expression_unit(node: Node, src: &[u8], units: &mut Vec<RawUnit>) -> Result<(), ParseError> {
    let expr = node.named_child(0).ok_or(ParseError)?;
    if matches!(expr.kind(), "assignment" | "augmented_assignment")
        && let Some(target) = field(expr, "left").map(first_target)
    {
        match target.kind() {
            "identifier" => {
                let name = text(target, src)?;
                let key = format!("var:{name}");
                units.push(raw_unit(DeclKind::Var, name, key, Some(target), node, src));
                return Ok(());
            }
            "attribute" | "subscript" => {
                let name = strip_whitespace(&text(target, src)?);
                let key = format!("assign:{name}");
                units.push(raw_unit(
                    DeclKind::Assign,
                    name,
                    key,
                    Some(target),
                    node,
                    src,
                ));
                return Ok(());
            }
            _ => {}
        }
    }
    let key = stmt_key(node, src)?;
    units.push(raw_unit(
        DeclKind::Stmt,
        key.clone(),
        format!("stmt:{key}"),
        None,
        node,
        src,
    ));
    Ok(())
}

/// The first target of an assignment's left side: `a` of `a, b`, `*a`,
/// `(a, b)`, `[a, b]`.
fn first_target(left: Node) -> Node {
    let mut node = left;
    while matches!(
        node.kind(),
        "pattern_list" | "tuple_pattern" | "list_pattern" | "list_splat_pattern"
    ) {
        match node.named_child(0) {
            Some(child) => node = child,
            None => break,
        }
    }
    node
}

/// The key without the `stmt:` prefix (which is also the `name`) of a top-level statement that is
/// not a definition or an assignment.
fn stmt_key(node: Node, src: &[u8]) -> Result<String, ParseError> {
    // A `\` + newline line continuation counts as whitespace too.
    let t = |n: Option<Node>| -> Result<String, ParseError> {
        let raw = text(n.ok_or(ParseError)?, src)?;
        Ok(collapse_ws(
            &raw.replace("\\\r\n", " ").replace("\\\n", " "),
        ))
    };
    let key = match node.kind() {
        "if_statement" => format!("if {}", t(field(node, "condition"))?),
        "while_statement" => format!("while {}", t(field(node, "condition"))?),
        "try_statement" => "try".to_string(),
        "with_statement" => format!(
            "with {}",
            t(first_descendant_of_kinds(node, &["with_item"]))?
        ),
        "for_statement" => format!(
            "for {} in {}",
            t(field(node, "left"))?,
            t(field(node, "right"))?
        ),
        "match_statement" => format!("match {}", t(field(node, "subject"))?),
        "expression_statement" => match node.named_child(0) {
            Some(expr) if expr.kind() == "call" => call_key(expr, src)?,
            _ => "expression".to_string(),
        },
        "delete_statement" => "del".to_string(),
        kind => kind.trim_end_matches("_statement").to_string(),
    };
    Ok(key)
}

/// `<callee>` or `<callee>:<first argument>` (a string's content, a name or
/// an attribute), `call` when the callee is not a plain dotted name.
fn call_key(call: Node, src: &[u8]) -> Result<String, ParseError> {
    let callee = field(call, "function").ok_or(ParseError)?;
    let callee = strip_whitespace(&text(callee, src)?);
    if callee.is_empty()
        || !callee
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '.')
    {
        return Ok("call".to_string());
    }
    let first = field(call, "arguments").and_then(|args| {
        let mut cursor = args.walk();
        args.named_children(&mut cursor)
            .find(|c| c.kind() != "comment")
    });
    let arg = match first {
        Some(a) if matches!(a.kind(), "identifier" | "attribute") => {
            Some(strip_whitespace(&text(a, src)?))
        }
        Some(a) if a.kind() == "string" => string_content(a, src)?,
        // `f("a" "b")`: the first literal stands for the argument.
        Some(a) if a.kind() == "concatenated_string" => match a.named_child(0) {
            Some(first) if first.kind() == "string" => string_content(first, src)?,
            _ => None,
        },
        _ => None,
    };
    Ok(match arg {
        Some(arg) if !arg.is_empty() => format!("{callee}:{arg}"),
        _ => callee,
    })
}

/// A string literal's content with whitespace collapsed, or `None` when it
/// has an interpolation.
fn string_content(string: Node, src: &[u8]) -> Result<Option<String>, ParseError> {
    let mut out = String::new();
    let mut cursor = string.walk();
    for child in string.named_children(&mut cursor) {
        match child.kind() {
            "string_content" => out.push_str(&text(child, src)?),
            "interpolation" => return Ok(None),
            _ => {}
        }
    }
    Ok(Some(collapse_ws(&out)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match PythonLanguage.decls(src.as_bytes()) {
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
        PythonLanguage.decls(src.as_bytes()).is_err()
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
    fn comment_only_file_is_a_single_header() {
        let d = check("# just a comment\n");
        assert_eq!(keys(&d), ["header"]);
    }

    #[test]
    fn header_takes_docstring_future_and_imports() {
        let src = "\
#!/usr/bin/env python
\"\"\"Module doc.\"\"\"
from __future__ import annotations

import os
from typing import (
    Any,
)

X = 1
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "var:X"]);
        assert_eq!(range(&d, "header"), (1, 9));
        assert_eq!(range(&d, "var:X"), (10, 10));
    }

    #[test]
    fn docstring_is_header_only_when_first() {
        let d = check("import os\n\"not a docstring\"\nX = 1\n");
        assert_eq!(keys(&d), ["header", "stmt:expression", "var:X"]);
    }

    #[test]
    fn import_only_try_and_type_checking_if_are_header() {
        let src = "\
import os
try:
    import ujson as json
except ImportError:
    import json
if TYPE_CHECKING:
    from a import B
else:
    pass
if typing.TYPE_CHECKING:
    import c

def f(): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 12));
    }

    #[test]
    fn try_with_other_content_is_a_stmt() {
        let src = "\
import os
try:
    import a
except ImportError:
    a = None

if sys.version_info >= (3, 10):
    import b
elif x:
    import c
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["header", "stmt:try", "stmt:if sys.version_info >= (3, 10)"]
        );
        assert_eq!(range(&d, "header"), (1, 1));
    }

    #[test]
    fn type_checking_with_elif_or_other_body_is_a_stmt() {
        let d = check("import os\nif TYPE_CHECKING:\n    X = 1\n");
        assert_eq!(keys(&d), ["header", "stmt:if TYPE_CHECKING"]);
        let d = check("import os\nif TYPE_CHECKING:\n    import a\nelif y:\n    import b\n");
        assert_eq!(keys(&d), ["header", "stmt:if TYPE_CHECKING"]);
        let d = check("if not TYPE_CHECKING:\n    import a\n");
        assert_eq!(keys(&d), ["stmt:if not TYPE_CHECKING"]);
    }

    #[test]
    fn leading_comment_goes_to_the_first_unit_without_imports() {
        let d = check("# License\n# text\n\ndef f(): ...\n");
        // No header-ish content: the header is only the leading blank run.
        assert_eq!(keys(&d), ["func:f"]);
        let d = check("\n# c\ndef f(): ...\n");
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 1));
    }

    #[test]
    fn later_import_rides_into_the_next_unit() {
        let src = "\
import a

def f(): ...
import b
X = 1
import c
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "var:X"]);
        assert_eq!(range(&d, "func:f"), (3, 3));
        // `import b` rides into X; `import c` after the last unit stays in it.
        assert_eq!(range(&d, "var:X"), (4, 6));
    }

    #[test]
    fn assignments_between_imports_are_absorbed_into_the_header() {
        let src = "\
import a
__all__ = [\"x\"]
import b

def f(): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 4));
    }

    #[test]
    fn simple_statements_between_header_items_are_absorbed() {
        let src = "\
\"\"\"Doc.\"\"\"
import a
type T = int
warnings.simplefilter(\"ignore\")
del a
from b import c
X = 1
def f(): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "var:X", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 6));
    }

    #[test]
    fn assignment_with_no_import_after_it_stays_a_unit() {
        let d = check(
            "import a
__all__ = [\"x\"]

def f(): ...
",
        );
        assert_eq!(keys(&d), ["header", "var:__all__", "func:f"]);
        let d = check("__all__ = [\"x\"]\nimport a\ndef f(): ...\n");
        assert_eq!(keys(&d), ["header", "func:f"]);
        let d = check("X = 1\ndef f(): ...\nimport a\n");
        assert_eq!(keys(&d), ["var:X", "func:f"]);
    }

    #[test]
    fn compound_statement_ends_the_headers_reach() {
        let src = "\
import a
if sys.platform == \"win32\":
    import b
import c
def f(): ...
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["header", "stmt:if sys.platform == \"win32\"", "func:f"]
        );
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "func:f"), (4, 5));
        let d = check("import a\nX = 1\nclass C: ...\nimport b\n");
        assert_eq!(keys(&d), ["header", "var:X", "class:C"]);
        assert_eq!(range(&d, "header"), (1, 1));
        // A decorated definition is a breaker too.
        let d = check("import a\nX = 1\n@d\ndef f(): ...\nimport b\n");
        assert_eq!(keys(&d), ["header", "var:X", "func:f"]);
    }

    #[test]
    fn without_a_breaker_only_the_leading_run_is_the_header() {
        let src = "\
import os
DEBUG = True
DATABASES = {}
SECRET = \"x\"
try:
    from .local import *
except ImportError:
    pass
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "var:DEBUG",
                "var:DATABASES",
                "var:SECRET",
                "stmt:try"
            ]
        );
        assert_eq!(range(&d, "header"), (1, 1));
        // After the header, even an import-only `try` is an ordinary `stmt`.
        assert_eq!(range(&d, "var:SECRET"), (4, 4));
        assert_eq!(range(&d, "stmt:try"), (5, 8));
        let d = check("import os\nA = 1\nB = 2\nfrom .base import *\n");
        assert_eq!(keys(&d), ["header", "var:A", "var:B"]);
        assert_eq!(range(&d, "var:B"), (3, 4));
    }

    #[test]
    fn every_kind_of_compound_statement_and_decorated_class_is_a_breaker() {
        let bodies = [
            "with open(\"f\") as fh:\n    pass\n",
            "for i in x:\n    pass\n",
            "while x:\n    pass\n",
            "match x:\n    case 1:\n        pass\n",
            "try:\n    import b\nexcept ImportError:\n    b = None\n",
            "if TYPE_CHECKING:\n    pass\n",
            "@dataclass\nclass C: ...\n",
        ];
        for body in bodies {
            let src = format!("import a\nX = 1\n{body}import b\n");
            let d = check(&src);
            // The breaker stops the absorption: `X` stays a unit and the
            // late import rides into the last unit.
            assert_eq!(d[0].key, "header", "{src}");
            assert_eq!(range(&d, "header"), (1, 1), "{src}");
            assert_eq!(d[1].key, "var:X", "{src}");
            assert_eq!(d.len(), 3, "{src}: {d:#?}");
            assert_eq!(d[2].end_line, line_count(&src), "{src}");
        }
    }

    #[test]
    fn leading_main_guard_is_a_breaker_and_later_import_rides() {
        let d = check("if __name__ == \"__main__\":\n    main()\nimport a\n");
        assert_eq!(keys(&d), ["stmt:if __name__ == \"__main__\""]);
    }

    #[test]
    fn docstring_only_file_is_a_single_header() {
        let d = check("\"\"\"Doc.\"\"\"\n");
        assert_eq!(keys(&d), ["header"]);
    }

    #[test]
    fn same_line_import_after_a_statement_is_absorbed_before_a_breaker() {
        let src = "import a\nX = 1; import b\ndef f(): ...\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 2));
    }

    #[test]
    fn header_try_and_type_checking_do_not_break_the_reach() {
        let src = "\
import a
try:
    import b
except ImportError:
    pass
__version__ = \"1\"
if TYPE_CHECKING:
    import c
X = 2
def f(): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "var:X", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 8));
    }

    #[test]
    fn header_sharing_a_line_with_the_first_unit() {
        let d = check("import os; X = 1\nY = 2\n");
        assert_eq!(keys(&d), ["var:X", "var:Y"]);
        assert_eq!(range(&d, "var:X"), (1, 1));
    }

    // --- functions ---

    #[test]
    fn functions_and_async_functions() {
        let src = "\
def a():
    return 1


async def b():
    return 2

@deco
def c(): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:a", "func:b", "func:c"][1..]);
        assert_eq!(range(&d, "func:a"), (1, 4));
        assert_eq!(range(&d, "func:b"), (5, 7));
        assert_eq!(range(&d, "func:c"), (8, 9));
        assert_eq!(find(&d, "func:a").kind, DeclKind::Func);
        assert_eq!(find(&d, "func:b").name, "b");
    }

    #[test]
    fn name_span_points_at_the_identifier() {
        let d = check("async def run(): ...\n");
        let s = d[0].name_span.unwrap();
        assert_eq!((s.line, s.start_char, s.end_char), (1, 10, 13));
    }

    #[test]
    fn overload_run_and_implementation_are_one_unit() {
        let src = "\
@overload
def f(x: int) -> int: ...
@overload
def f(x: str) -> str: ...
def f(x):
    return x

def g(): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "func:g"]);
        assert_eq!(range(&d, "func:f"), (1, 7));
    }

    #[test]
    fn same_name_with_a_unit_between_gets_a_numbered_key() {
        let src = "\
def f(): ...
X = 1
def f(): ...
Y = 2
def f(): ...
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["func:f", "var:X", "func:f#2", "var:Y", "func:f#3"]
        );
    }

    #[test]
    fn trailing_comment_in_a_block_goes_to_the_next_unit() {
        let src = "\
def f():
    return 1
    # explains g

def g():
    return 2
";
        let d = check(src);
        // The comment is at the body's indentation, so the grammar puts it
        // inside f's block; it belongs to g's leading lines for us.
        assert_eq!(range(&d, "func:f"), (1, 2));
        assert_eq!(range(&d, "func:g"), (3, 6));
    }

    #[test]
    fn comment_after_a_nested_block_goes_to_the_next_unit() {
        let src = "\
def f():
    if x:
        y()
        # tail of the if
    # tail of f
# before g
def g(): ...
";
        let d = check(src);
        assert_eq!(range(&d, "func:f"), (1, 3));
        assert_eq!(range(&d, "func:g"), (4, 7));
    }

    #[test]
    fn comment_separated_by_a_blank_line_stays_with_the_next_unit() {
        let src = "\
def f(): ...

# about g

@deco
def g(): ...
";
        let d = check(src);
        assert_eq!(range(&d, "func:f"), (1, 2));
        assert_eq!(range(&d, "func:g"), (3, 6));
    }

    #[test]
    fn nested_functions_and_lambdas_are_not_units() {
        let d = check("def f():\n    def g(): ...\n    h = lambda: 1\n    class C: ...\n");
        assert_eq!(keys(&d), ["func:f"]);
    }

    // --- classes ---

    #[test]
    fn class_splits_into_head_and_methods() {
        let src = "\
@dataclass
class C(Base):
    \"\"\"Doc.\"\"\"

    x: int = 0
    y = 1

    def __init__(self):
        self.x = 1

    @property
    def p(self): ...

    @p.setter
    def p(self, v): ...

    async def run(self): ...
    z = 3

W = 1
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.__init__",
                "method:C.p",
                "method:C.run",
                "var:W"
            ]
        );
        assert_eq!(range(&d, "class:C"), (1, 7));
        assert_eq!(range(&d, "method:C.__init__"), (8, 10));
        assert_eq!(range(&d, "method:C.p"), (11, 16));
        // `z = 3` after the last method is part of it.
        assert_eq!(range(&d, "method:C.run"), (17, 19));
        assert_eq!(find(&d, "class:C").kind, DeclKind::Class);
        assert_eq!(find(&d, "method:C.run").kind, DeclKind::Method);
        assert_eq!(find(&d, "method:C.run").name, "C.run");
        assert_eq!(find(&d, "class:C").name, "C");
    }

    #[test]
    fn class_variable_after_a_method_rides_into_the_next_method() {
        let src = "\
class C:
    def a(self): ...
    X = 1
    def b(self): ...
";
        let d = check(src);
        assert_eq!(range(&d, "class:C"), (1, 1));
        assert_eq!(range(&d, "method:C.a"), (2, 2));
        assert_eq!(range(&d, "method:C.b"), (3, 4));
    }

    #[test]
    fn class_without_methods_is_one_unit() {
        let d = check("class E(Exception):\n    \"\"\"Doc.\"\"\"\n    code = 1\n\nclass P: pass\n");
        assert_eq!(keys(&d), ["class:E", "class:P"]);
        assert_eq!(range(&d, "class:E"), (1, 4));
    }

    #[test]
    fn multiline_class_signature_stays_in_the_head() {
        let src = "\
class C(
    A,
    B,
):
    def f(self): ...
";
        let d = check(src);
        assert_eq!(range(&d, "class:C"), (1, 4));
        assert_eq!(range(&d, "method:C.f"), (5, 5));
    }

    #[test]
    fn nested_class_is_split_the_same_way() {
        let src = "\
class Outer:
    \"\"\"Doc.\"\"\"
    a = 1

    class Inner:
        b = 2

        def f(self): ...

        def g(self): ...

    def h(self): ...
    # tail
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Outer",
                "class:Outer.Inner",
                "method:Outer.Inner.f",
                "method:Outer.Inner.g",
                "method:Outer.h"
            ]
        );
        assert_eq!(range(&d, "class:Outer"), (1, 4));
        assert_eq!(range(&d, "class:Outer.Inner"), (5, 7));
        assert_eq!(range(&d, "method:Outer.Inner.f"), (8, 9));
        assert_eq!(range(&d, "method:Outer.Inner.g"), (10, 11));
        assert_eq!(range(&d, "method:Outer.h"), (12, 13));
        assert_eq!(find(&d, "class:Outer.Inner").name, "Outer.Inner");
    }

    #[test]
    fn last_nested_class_carries_the_outer_tail() {
        let src = "\
class Outer:
    class Inner:
        def f(self): ...
    tail = 1
X = 1
";
        let d = check(src);
        assert_eq!(range(&d, "method:Outer.Inner.f"), (3, 4));
        assert_eq!(range(&d, "var:X"), (5, 5));
    }

    #[test]
    fn nested_class_without_methods_between_outer_methods() {
        let src = "\
class Outer:
    def a(self): ...
    class Inner:
        x = 1
    def b(self): ...
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Outer",
                "method:Outer.a",
                "class:Outer.Inner",
                "method:Outer.b"
            ]
        );
        assert_eq!(range(&d, "class:Outer.Inner"), (3, 4));
    }

    #[test]
    fn same_method_name_in_different_classes_is_distinct() {
        let d = check("class A:\n    def f(self): ...\nclass B:\n    def f(self): ...\n");
        assert_eq!(keys(&d), ["class:A", "method:A.f", "class:B", "method:B.f"]);
    }

    #[test]
    fn overloads_in_a_class_are_one_unit() {
        let src = "\
class C:
    @overload
    def f(self, x: int) -> int: ...
    @overload
    def f(self, x: str) -> str: ...
    def f(self, x): ...
    def g(self): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["class:C", "method:C.f", "method:C.g"]);
        assert_eq!(range(&d, "method:C.f"), (2, 6));
    }

    #[test]
    fn class_order_with_a_method_between_same_names_numbers_them() {
        let src = "\
class C:
    def f(self): ...
    def g(self): ...
    def f(self): ...
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "method:C.f", "method:C.g", "method:C.f#2"]
        );
    }

    #[test]
    fn conditional_defs_in_a_class_body_are_not_units() {
        let d = check("class C:\n    if X:\n        def f(self): ...\n    def g(self): ...\n");
        assert_eq!(keys(&d), ["class:C", "method:C.g"]);
        assert_eq!(range(&d, "class:C"), (1, 3));
    }

    // --- var / assign / type ---

    #[test]
    fn var_forms() {
        let src = "\
X = 1
Y: int = 2
Z: int
A = B = 3
c, d = 1, 2
(e, f) = 1, 2
*g, h = 1, 2
N += 1
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "var:X", "var:Y", "var:Z", "var:A", "var:c", "var:e", "var:g", "var:N"
            ]
        );
        assert!(d.iter().all(|d| d.kind == DeclKind::Var));
        assert_eq!(find(&d, "var:X").name, "X");
    }

    #[test]
    fn repeated_var_is_numbered() {
        let d = check("__all__ = ['a']\n__all__ += ['b']\n");
        assert_eq!(keys(&d), ["var:__all__", "var:__all__#2"]);
    }

    #[test]
    fn assign_to_attribute_or_subscript() {
        let src = "\
Foo.bar = 1
os.environ [ \"X\" ] = \"1\"
a.b, c = 1, 2
Foo.count += 1
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "assign:Foo.bar",
                "assign:os.environ[\"X\"]",
                "assign:a.b",
                "assign:Foo.count"
            ]
        );
        let a = find(&d, "assign:Foo.bar");
        assert_eq!(a.kind, DeclKind::Assign);
        assert_eq!(a.name, "Foo.bar");
    }

    #[test]
    fn type_alias_statement() {
        let d = check("type X = int\ntype Pair[T] = tuple[T, T]\n");
        assert_eq!(keys(&d), ["type:X", "type:Pair"]);
        assert_eq!(d[0].kind, DeclKind::Type);
        assert_eq!(d[1].name, "Pair");
    }

    // --- stmt ---

    #[test]
    fn stmt_keys() {
        let src = "\
if __name__ == \"__main__\":
    main()

if  sys.version_info   >= (3, 10):
    pass
elif x:
    pass

while True:
    break

try:
    f()
except E:
    pass

with open(\"f\") as fh, lock:
    pass

for i in range(3):
    pass

match command:
    case 1:
        pass

setup()
app.register_blueprint(bp, url_prefix=\"/x\")
warnings.filterwarnings(\"ignore\", category=Warning)
setup(name=\"x\")
logging.basicConfig(level=1)
foo(1)
f(x)(y)

del a
assert x
global q
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "stmt:if __name__ == \"__main__\"",
                "stmt:if sys.version_info >= (3, 10)",
                "stmt:while True",
                "stmt:try",
                "stmt:with open(\"f\") as fh",
                "stmt:for i in range(3)",
                "stmt:match command",
                "stmt:setup",
                "stmt:app.register_blueprint:bp",
                "stmt:warnings.filterwarnings:ignore",
                "stmt:setup#2",
                "stmt:logging.basicConfig",
                "stmt:foo",
                "stmt:call",
                "stmt:del",
                "stmt:assert",
                "stmt:global",
            ]
        );
        let s = find(&d, "stmt:app.register_blueprint:bp");
        assert_eq!(s.kind, DeclKind::Stmt);
        assert_eq!(s.name, "app.register_blueprint:bp");
        assert!(s.name_span.is_none());
    }

    #[test]
    fn stmt_does_not_look_inside() {
        let src = "\
if X:
    def f(): ...
    class C: ...
else:
    def f(): ...
";
        let d = check(src);
        assert_eq!(keys(&d), ["stmt:if X"]);
    }

    #[test]
    fn repeated_stmt_keys_are_numbered() {
        let d = check("try:\n    a()\nexcept E:\n    pass\ntry:\n    b()\nfinally:\n    pass\n");
        assert_eq!(keys(&d), ["stmt:try", "stmt:try#2"]);
    }

    #[test]
    fn string_argument_with_interpolation_is_not_in_the_key() {
        let d = check("a.b(f\"x{y}\")\nc.d(\"a  b\")\ne.f(1)\n");
        assert_eq!(keys(&d), ["stmt:a.b", "stmt:c.d:a b", "stmt:e.f"]);
    }

    #[test]
    fn line_continuation_counts_as_whitespace_in_stmt_keys() {
        let d = check("if a and \\\n        b:\n    pass\nwhile x or \\\r\n  y:\n    pass\n");
        assert_eq!(keys(&d), ["stmt:if a and b", "stmt:while x or y"]);
    }

    #[test]
    fn concatenated_string_argument_uses_its_first_literal() {
        let d = check("a.b(\"x\" \"y\")\nc.d(f\"{z}\" \"y\")\n");
        assert_eq!(keys(&d), ["stmt:a.b:x", "stmt:c.d"]);
    }

    #[test]
    fn same_line_statements_join() {
        let d = check("X = 1; Y = 2\nZ = 3\n");
        assert_eq!(keys(&d), ["var:X", "var:Z"]);
        assert_eq!(range(&d, "var:X"), (1, 1));
    }

    // --- misc ---

    #[test]
    fn crlf_and_missing_trailing_newline() {
        let src = "def f():\r\n    return 1\r\n\r\nX = 1";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "var:X"]);
        assert_eq!(range(&d, "var:X"), (4, 4));
    }

    #[test]
    fn pyi_stub_file() {
        let src = "\
import sys
from typing import overload

if sys.version_info >= (3, 10):
    def f() -> int: ...

class C:
    x: int
    @overload
    def m(self, a: int) -> int: ...
    @overload
    def m(self, a: str) -> str: ...
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "stmt:if sys.version_info >= (3, 10)",
                "class:C",
                "method:C.m"
            ]
        );
        let Outline::Decls(via_outline) = outline("stubs/x.pyi", src.as_bytes()) else {
            panic!("expected decls");
        };
        assert_eq!(via_outline, d);
    }

    #[test]
    fn syntax_error_degrades_the_file() {
        assert!(is_parse_error("def f(:\n    pass\n"));
        assert!(is_parse_error(
            "class C:\n    def f(self):\n        x = (\n"
        ));
        assert!(matches!(outline("a.py", b"def f(:\n"), Outline::ParseError));
    }

    #[test]
    fn invalid_utf8_and_nul_are_parse_errors() {
        assert!(PythonLanguage.decls(b"X = '\xff'\n").is_err());
        assert!(PythonLanguage.decls(b"X = 1\0\n").is_err());
    }

    #[test]
    fn hash_changes_only_for_the_edited_unit() {
        let a = decls("def f():\n    return 1\n\ndef g():\n    return 2\n");
        let b = decls("def f():\n    return 1\n\ndef g():\n    return 3\n");
        assert_eq!(find(&a, "func:f").hash, find(&b, "func:f").hash);
        assert_ne!(find(&a, "func:g").hash, find(&b, "func:g").hash);
    }

    #[test]
    fn partition_holds_for_a_mixed_file() {
        let src = "\
#!/usr/bin/env python3
\"\"\"Doc.\"\"\"
from __future__ import annotations
import os

try:
    import a
except ImportError:
    a = None

__all__ = ['f']

class A(Base):
    '''Doc.'''
    x = 1

    def m(self):
        pass
        # trailing

    # leading n
    @staticmethod
    def n(): ...

    class B:
        def q(self): ...

def f(): ...  # same-line comment
# dangling comment at the end
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "stmt:try",
                "var:__all__",
                "class:A",
                "method:A.m",
                "method:A.n",
                "class:A.B",
                "method:A.B.q",
                "func:f"
            ]
        );
    }
}
