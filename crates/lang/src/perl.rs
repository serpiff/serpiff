//! Perl declaration extraction via `ts-parser-perl` (docs/design.md §4,
//! "Perl", Issue #423).
//!
//! `.pl` / `.pm` / `.t` / `.PL` / `.psgi` (case-sensitive, see
//! [`crate::is_perl_path`]). The shape follows [`python`](crate::python): a
//! file splits into a `header` plus one unit per top-level statement, and a
//! `package` block (`package X { … }`, `{ package X; … }`, or the 5.38
//! `class X { … }`) splits into a head unit plus one unit per `sub` /
//! `method`. Nothing inside a `sub` body is ever looked at.
//!
//! ## Units
//!
//! - `sub f { … }` / `sub f;` is [`DeclKind::Func`] (`func:f`). A sub of the
//!   file's *main package* (the header's `package X;`, else `main`) has a bare
//!   key; a sub of any other package (inside a package block, after a later
//!   `package X;` statement) is `func:X::f`; a written `sub Foo::bar` keeps its
//!   written name.
//! - A package block is a [`DeclKind::Class`] head (`package:X`, or `class:X`
//!   for the 5.38 `class`) from its opening to just before its first sub (or
//!   a second `package X;` inside it), then the subs; the last unit runs to
//!   the end of the block. The second and later `package X;` statements, at
//!   file scope or inside a block, are class heads too, running to just
//!   before the next breaker ([`absorb`]).
//! - `our` / `my` / `state` declarations are [`DeclKind::Var`] (`var:$X`),
//!   other assignments are [`DeclKind::Assign`] (`assign:$Foo::x`), everything
//!   else is a [`DeclKind::Stmt`] keyed by [`stmt_key`].
//! - The header runs from the top to the last header item (shebang, comments,
//!   POD, the first `package X;`, `use` / `no` / `require`, `has` / `extends` /
//!   `with`) before the first breaker (a `sub`, a package block, a `class`, a
//!   phaser, a compound statement, a second `package X;`); simple statements
//!   in between are absorbed. A file without a breaker only gets its leading
//!   unbroken run of header items. A `use` after the header is not a unit and
//!   rides into the next unit (the previous one at the end of the file).
//! - A trailing true value (`1;`, `__PACKAGE__;`, `"true";`) followed only by
//!   comments, POD and `__END__` is attached to the previous unit.
//! - `__END__` / `__DATA__` and everything after it is one `stmt` unit.
//!
//! ## Syntax errors
//!
//! An `ERROR` / `MISSING` node anywhere makes the file a [`ParseError`].

use std::cell::RefCell;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, RawUnit, UnitSpec, clamp_header_end, collapse_ws, end_line, field,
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
        .set_language(&ts_parser_perl::LANGUAGE.into())
        .expect("ts-parser-perl grammar failed to load");
    parser
}

/// [`crate::Language`] implementation for Perl, backed by `ts-parser-perl`.
pub struct PerlLanguage;

impl crate::Language for PerlLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(ts_parser_perl::LANGUAGE.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        partition::validate_text(src)?;

        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .ok_or(ParseError)?;
        let root = tree.root_node();
        if root.kind() != "source_file" || root.has_error() {
            return Err(ParseError);
        }

        let items = collect_items(root);
        let (header_end, raw_units) = file_units(&items, shebang_line(root, src), src)?;

        let raw_units = merge_same_line(raw_units);
        // A header item sharing its last line with the first unit
        // (`use strict; sub f {}`) leaves that line to the unit.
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

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        crate::call_sites::collect_with_parent(
            src,
            lines,
            || PARSER.with(|p| p.borrow_mut().parse(src, None)),
            |node, parent| perl_call_name(node, parent, src),
        )
    }
}

/// The node naming what a Perl call calls (docs/design.md §72): the
/// `function` of a `function_call_expression` / `ambiguous_function_call_expression`
/// when it is a bareword with no children (`foo(...)`, `foo $x;`,
/// `Foo::bar(...)`); the `varname` of an `&foo(...)` / `&foo;` (a `function`
/// whose first child is `&`); the `method` of a `method_call_expression` when
/// it is a bareword (`$o->m`, `Foo->new`, `$s->SUPER::new`). A builtin list
/// operator (`print`, `die`, `push`, ...) is a `function` holding the
/// keyword's anonymous token as a child, so it is not a bareword and is not
/// picked. Dynamic names (`&$code`, `$o->$m()`) have children and are not
/// picked either. Never recurses; `parent` comes from the walk.
///
/// Told from the parent, one level up (all of them shapes the grammar wraps
/// as a call): an argument-less `&foo` that only names the sub (`defined &foo`,
/// `exists &foo`, `undef &foo`, `goto &foo`); the filehandle of `print FH
/// "x"` (`print` / `printf` / `say` whose `arguments` is a parenless call
/// named by an all-caps word);
/// the class of `new Foo(1)` / `new Foo 1, 2`; and a `CORE::` name.
fn perl_call_name<'t>(node: Node<'t>, parent: Option<Node<'t>>, src: &[u8]) -> Option<Node<'t>> {
    let name = match node.kind() {
        "function_call_expression" | "ambiguous_function_call_expression" => {
            let function = node.child_by_field_name("function")?;
            match function.child(0) {
                // A bareword.
                None => {
                    if is_filehandle_or_class(node, parent, src) {
                        return None;
                    }
                    function
                }
                Some(first) if first.kind() == "&" => {
                    if node.child_count() == 1 && names_only(parent) {
                        return None;
                    }
                    let mut cursor = function.walk();
                    function
                        .children(&mut cursor)
                        .find(|n| n.kind() == "varname")?
                }
                // A builtin keyword, or a dynamic name.
                Some(_) => return None,
            }
        }
        "method_call_expression" => node.child_by_field_name("method")?,
        _ => return None,
    };
    (name.child_count() == 0 && !text_of(name, src).starts_with(b"CORE::")).then_some(name)
}

fn text_of<'s>(node: Node, src: &'s [u8]) -> &'s [u8] {
    src.get(node.start_byte()..node.end_byte()).unwrap_or(&[])
}

/// Whether an argument-less `&foo` call node only names the sub: the operand
/// of `defined` / `exists` / `undef` / `goto`.
fn names_only(parent: Option<Node>) -> bool {
    let Some(parent) = parent else {
        return false;
    };
    match parent.kind() {
        "goto_expression" | "undef_expression" => true,
        "func1op_call_expression" => parent
            .child_by_field_name("function")
            .is_some_and(|f| matches!(f.kind(), "defined" | "exists")),
        _ => false,
    }
}

/// Whether the bareword call `node` (its name is `function`) is really the
/// filehandle of `print FH "x"` / `printf` / `say`, or the class of `new
/// Foo(1)`: the `arguments` of a call to one of those names. After `print` /
/// `printf` / `say` only an all-caps word (`FH`, `OUT`, `LOG`, by convention)
/// is taken for a handle: Perl does not read a declared sub (`print Dumper
/// $x;`, `say foo $x;`) as one, so those stay calls.
fn is_filehandle_or_class(node: Node, parent: Option<Node>, src: &[u8]) -> bool {
    let Some(parent) = parent else {
        return false;
    };
    if !matches!(
        parent.kind(),
        "ambiguous_function_call_expression" | "function_call_expression"
    ) || parent.child_by_field_name("arguments") != Some(node)
    {
        return false;
    }
    // `print STDERR foo 1;` / `print {$fh} foo 1;` / `print $fh foo 1;`: the
    // handle is already there, so the word is a call.
    let mut cursor = parent.walk();
    if parent
        .children(&mut cursor)
        .any(|c| c.kind() == "indirect_object")
    {
        return false;
    }
    let Some(callee) = parent.child_by_field_name("function") else {
        return false;
    };
    match callee.child(0) {
        Some(keyword) => {
            matches!(keyword.kind(), "print" | "printf" | "say")
                && node.kind() == "ambiguous_function_call_expression"
                && node.child_by_field_name("function").is_some_and(|f| {
                    let w = text_of(f, src);
                    w.first().is_some_and(u8::is_ascii_uppercase)
                        && w.iter()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
                })
        }
        None => {
            parent.kind() == "ambiguous_function_call_expression" && text_of(callee, src) == b"new"
        }
    }
}

// --- statements of a scope ---

/// One statement of a scope (the file or a block) with its syntactic end
/// extended over the `;` and heredoc bodies the grammar leaves outside it.
struct Item<'t> {
    node: Node<'t>,
    end: u32,
}

/// The statements among `parent`'s children, without comments and POD. The
/// `;` that ends an expression statement and a heredoc body are siblings of
/// the statement in this grammar, so they extend the previous item's end.
fn collect_items(parent: Node) -> Vec<Item> {
    let mut items: Vec<Item> = Vec::new();
    let mut cursor = parent.walk();
    for child in parent.children(&mut cursor) {
        match child.kind() {
            "comment" | "pod" | "data_section" => {}
            ";" | "heredoc_content" => {
                if let Some(last) = items.last_mut() {
                    last.end = last.end.max(end_line(child));
                }
            }
            _ if !child.is_named() => {}
            _ => items.push(Item {
                node: child,
                end: end_line(child),
            }),
        }
    }
    items
}

/// The line of a leading `#!` comment (the file's first bytes, after a BOM).
fn shebang_line(root: Node, src: &[u8]) -> Option<u32> {
    let first = root.child(0)?;
    let bom = if src.starts_with(b"\xEF\xBB\xBF") {
        3
    } else {
        0
    };
    (first.kind() == "comment" && first.start_byte() == bom && src[bom..].starts_with(b"#!"))
        .then(|| end_line(first))
}

/// What a statement is, as far as the header and the partition care.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Shape {
    /// `use` / `no` / `use VERSION`.
    Use,
    /// `require X;` and the `has` / `extends` / `with` calls.
    HeaderCall,
    /// `package X;` (`class X;` when the flag is set).
    PackageStmt {
        is_class: bool,
    },
    /// `package X { … }` (`class X { … }` when the flag is set).
    PackageBlock {
        is_class: bool,
    },
    /// A bare block `{ … }`.
    BareBlock,
    Sub,
    /// A phaser (`BEGIN { … }`, `ADJUST { … }`).
    Phaser,
    /// `if` / `unless` / `while` / `until` / `for` / `foreach` / `try` / …
    Compound,
    /// `__END__` / `__DATA__`.
    Eof,
    Simple,
}

fn unwrap_label(node: Node) -> Node {
    if node.kind() == "statement_label" {
        field(node, "statement").unwrap_or(node)
    } else {
        node
    }
}

fn first_named(node: Node) -> Option<Node> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .find(|c| c.kind() != "comment")
}

fn shape(node: Node, src: &[u8]) -> Shape {
    let node = unwrap_label(node);
    match node.kind() {
        "use_statement" | "use_version_statement" => Shape::Use,
        "package_statement" | "class_statement" => {
            let is_class = node.kind() == "class_statement";
            if node.children(&mut node.walk()).any(|c| c.kind() == "block") {
                Shape::PackageBlock { is_class }
            } else {
                Shape::PackageStmt { is_class }
            }
        }
        "block_statement" => Shape::BareBlock,
        "subroutine_declaration_statement" | "method_declaration_statement" => Shape::Sub,
        "phaser_statement" | "class_phaser_statement" => Shape::Phaser,
        "conditional_statement"
        | "loop_statement"
        | "for_statement"
        | "cstyle_for_statement"
        | "try_statement"
        | "defer_statement"
        | "format_statement"
        | "role_statement" => Shape::Compound,
        "eof_marker" => Shape::Eof,
        "expression_statement" => match first_named(node) {
            Some(expr) if expr.kind() == "require_expression" => Shape::HeaderCall,
            Some(expr) if is_call(expr) => {
                let callee = field(expr, "function")
                    .and_then(|f| text(f, src).ok())
                    .unwrap_or_default();
                if matches!(callee.as_str(), "has" | "extends" | "with") {
                    Shape::HeaderCall
                } else {
                    Shape::Simple
                }
            }
            _ => Shape::Simple,
        },
        _ => Shape::Simple,
    }
}

fn is_call(expr: Node) -> bool {
    matches!(
        expr.kind(),
        "ambiguous_function_call_expression" | "function_call_expression"
    )
}

fn is_breaker(shape: Shape) -> bool {
    matches!(
        shape,
        Shape::PackageStmt { .. }
            | Shape::PackageBlock { .. }
            | Shape::BareBlock
            | Shape::Sub
            | Shape::Phaser
            | Shape::Compound
    )
}

fn is_header_kind(shape: Shape) -> bool {
    matches!(shape, Shape::Use | Shape::HeaderCall)
}

/// The index of the last item a package statement at `from - 1` absorbs:
/// the last header item before the next breaker, or the leading unbroken run
/// of header items when no breaker follows. `None` absorbs nothing.
fn absorb(shapes: &[Shape], from: usize) -> Option<usize> {
    let n = shapes.len();
    let breaker = (from..n).find(|&i| is_breaker(shapes[i]));
    match breaker {
        Some(b) => (from..b).rev().find(|&i| is_header_kind(shapes[i])),
        None => (from..n).take_while(|&i| is_header_kind(shapes[i])).last(),
    }
}

/// Whether `node` is a statement that is only a true value: a number, a
/// string, or `__PACKAGE__`.
fn is_true_value(node: Node, src: &[u8]) -> bool {
    if node.kind() != "expression_statement" {
        return false;
    }
    match first_named(node) {
        Some(expr) => match expr.kind() {
            "number" | "string_literal" | "interpolated_string_literal" => true,
            "func0op_call_expression" => text(expr, src).is_ok_and(|t| t == "__PACKAGE__"),
            _ => false,
        },
        None => false,
    }
}

/// The header's syntactic end, and the file's units in source order.
fn file_units(
    items: &[Item],
    shebang_end: Option<u32>,
    src: &[u8],
) -> Result<(Option<u32>, Vec<RawUnit>), ParseError> {
    let n = items.len();
    let shapes: Vec<Shape> = items.iter().map(|i| shape(i.node, src)).collect();
    // The first `package X;` belongs to the header, whatever follows it.
    let first_pkg = shapes
        .iter()
        .position(|s| matches!(s, Shape::PackageStmt { is_class: false }));
    let header_kind = |i: usize| is_header_kind(shapes[i]) || Some(i) == first_pkg;
    let breaker = (0..n).find(|&i| is_breaker(shapes[i]) && Some(i) != first_pkg);
    let last_item = match breaker {
        Some(b) => (0..b).rev().find(|&i| header_kind(i)),
        None => (0..n).take_while(|&i| header_kind(i)).last(),
    };
    // A shebang is a header item of its own: it makes a header even when no
    // statement does.
    let mut header_end = last_item.map(|i| items[i].end).or(shebang_end);

    // The file's main package: the header's `package X;`, else `main`.
    let main = match (first_pkg, last_item) {
        (Some(p), Some(l)) if p <= l => package_name(items[p].node, src)?.0,
        _ => "main".to_string(),
    };
    let mut pkg = main.clone();

    // A trailing true value, followed by nothing but the `__END__` marker.
    let tail = {
        let last = if n > 0 && shapes[n - 1] == Shape::Eof {
            n.checked_sub(2)
        } else {
            n.checked_sub(1)
        };
        last.filter(|&i| is_true_value(items[i].node, src))
    };

    let mut units: Vec<RawUnit> = Vec::new();
    let mut i = 0;
    while i < n {
        let item = &items[i];
        let skip = last_item.is_some_and(|l| i <= l);
        let this = i;
        i += 1;
        if skip {
            continue;
        }
        if Some(this) == tail && (header_end.is_some() || !units.is_empty()) {
            match units.last_mut() {
                Some(prev) => prev.syntactic_end = prev.syntactic_end.max(item.end),
                None => header_end = Some(item.end),
            }
            continue;
        }
        match shapes[this] {
            Shape::Use => {}
            Shape::Eof => {
                let marker = text(item.node, src)?;
                units.push(RawUnit {
                    kind: DeclKind::Stmt,
                    name: marker.clone(),
                    key: format!("stmt:{marker}"),
                    name_span: None,
                    start_line: start_line(item.node),
                    syntactic_end: item.end,
                    overload_suffix: None,
                });
            }
            Shape::Sub => units.push(sub_unit(item, &pkg, &main, src)?),
            Shape::PackageBlock { is_class } => {
                let node = unwrap_label(item.node);
                let (name, name_node) = package_name(node, src)?;
                let block = node
                    .children(&mut node.walk())
                    .find(|c| c.kind() == "block")
                    .ok_or(ParseError)?;
                let members = collect_items(block);
                container_units(
                    item,
                    is_class,
                    (&name, name_node),
                    start_line(block),
                    members,
                    &main,
                    src,
                    &mut units,
                )?;
            }
            Shape::BareBlock => {
                let node = unwrap_label(item.node);
                let mut members = collect_items(node);
                let lead = members
                    .first()
                    .and_then(|first| match shape(first.node, src) {
                        Shape::PackageStmt { is_class } => Some((is_class, first.end)),
                        _ => None,
                    });
                match lead {
                    Some((is_class, lead_end)) => {
                        let first = members.remove(0);
                        let (name, name_node) = package_name(first.node, src)?;
                        container_units(
                            item,
                            is_class,
                            (&name, name_node),
                            lead_end,
                            members,
                            &main,
                            src,
                            &mut units,
                        )?;
                    }
                    None => units.push(stmt_unit(item, src)?),
                }
            }
            Shape::PackageStmt { is_class } => {
                let node = unwrap_label(item.node);
                let (name, name_node) = package_name(node, src)?;
                let mut end = item.end;
                if let Some(last) = absorb(&shapes, this + 1) {
                    end = end.max(items[last].end);
                    i = last + 1;
                }
                units.push(RawUnit {
                    kind: DeclKind::Class,
                    name: name.clone(),
                    key: format!("{}:{name}", if is_class { "class" } else { "package" }),
                    name_span: maybe_span(name_node, src),
                    start_line: start_line(item.node),
                    syntactic_end: end,
                    overload_suffix: None,
                });
                pkg = name;
            }
            Shape::HeaderCall | Shape::Phaser | Shape::Compound | Shape::Simple => {
                units.push(statement_unit(item, src)?)
            }
        }
    }
    Ok((header_end, units))
}

/// The name of a `package` / `class` node, and the node that holds it.
fn package_name<'t>(node: Node<'t>, src: &[u8]) -> Result<(String, Node<'t>), ParseError> {
    let name_node = field(unwrap_label(node), "name").ok_or(ParseError)?;
    Ok((text(name_node, src)?, name_node))
}

/// `name` as the key of a sub of package `pkg` in a file whose main package
/// is `main`: a written qualified name and the main package's subs stay bare.
fn qualify(name: &str, pkg: &str, main: &str) -> String {
    if name.contains("::") || pkg == main {
        name.to_string()
    } else {
        format!("{pkg}::{name}")
    }
}

fn sub_unit(item: &Item, pkg: &str, main: &str, src: &[u8]) -> Result<RawUnit, ParseError> {
    let node = unwrap_label(item.node);
    let name_node = field(node, "name").ok_or(ParseError)?;
    let name = qualify(&text(name_node, src)?, pkg, main);
    Ok(RawUnit {
        kind: DeclKind::Func,
        key: format!("func:{name}"),
        name,
        name_span: maybe_span(name_node, src),
        start_line: start_line(item.node),
        syntactic_end: item.end,
        overload_suffix: None,
    })
}

/// Splits a package block into its head and one unit per sub. `lead_end` is
/// the line the block's opening ends on (the `{`, or the `package X;`
/// statement of a bare block); `members` are the block's statements after it.
#[allow(clippy::too_many_arguments)]
fn container_units(
    owner: &Item,
    is_class: bool,
    (name, name_node): (&str, Node),
    lead_end: u32,
    members: Vec<Item>,
    main: &str,
    src: &[u8],
    units: &mut Vec<RawUnit>,
) -> Result<(), ParseError> {
    let shapes: Vec<Shape> = members.iter().map(|m| shape(m.node, src)).collect();
    let is_marker = |s: Shape| matches!(s, Shape::Sub | Shape::PackageStmt { .. });
    let first_marker = shapes.iter().position(|&s| is_marker(s));
    let head_end = match first_marker {
        None => owner.end,
        Some(first) => members[..first]
            .last()
            .map_or(lead_end, |m| m.end.max(lead_end)),
    };
    units.push(RawUnit {
        kind: DeclKind::Class,
        name: name.to_string(),
        key: format!("{}:{name}", if is_class { "class" } else { "package" }),
        name_span: maybe_span(name_node, src),
        start_line: start_line(owner.node),
        syntactic_end: head_end,
        overload_suffix: None,
    });
    let first_unit = units.len();
    let mut pkg = name.to_string();
    let mut i = first_marker.unwrap_or(members.len());
    while i < members.len() {
        let this = i;
        i += 1;
        match shapes[this] {
            Shape::Sub => units.push(sub_unit(&members[this], &pkg, main, src)?),
            Shape::PackageStmt { is_class } => {
                let (pname, pname_node) = package_name(members[this].node, src)?;
                let mut end = members[this].end;
                if let Some(last) = absorb(&shapes, this + 1) {
                    end = end.max(members[last].end);
                    i = last + 1;
                }
                units.push(RawUnit {
                    kind: DeclKind::Class,
                    name: pname.clone(),
                    key: format!("{}:{pname}", if is_class { "class" } else { "package" }),
                    name_span: maybe_span(pname_node, src),
                    start_line: start_line(members[this].node),
                    syntactic_end: end,
                    overload_suffix: None,
                });
                pkg = pname;
            }
            _ => {}
        }
    }
    // The block's last unit carries its closing brace.
    if let Some(last) = units[first_unit..].last_mut() {
        last.syntactic_end = owner.end;
    }
    Ok(())
}

// --- statements ---

fn stmt_unit(item: &Item, src: &[u8]) -> Result<RawUnit, ParseError> {
    let key = stmt_key(item.node, src)?;
    Ok(RawUnit {
        kind: DeclKind::Stmt,
        name: key.clone(),
        key: format!("stmt:{key}"),
        name_span: None,
        start_line: start_line(item.node),
        syntactic_end: item.end,
        overload_suffix: None,
    })
}

/// The unit of one statement that is not a sub or a package: a `var`, an
/// `assign`, or a `stmt`.
fn statement_unit(item: &Item, src: &[u8]) -> Result<RawUnit, ParseError> {
    let node = unwrap_label(item.node);
    if node.kind() == "expression_statement"
        && let Some(expr) = first_named(node).map(unwrap_postfix)
    {
        let make = |kind: DeclKind, name: String, key: String, span: Node| RawUnit {
            kind,
            name,
            key,
            name_span: maybe_span(span, src),
            start_line: start_line(item.node),
            syntactic_end: item.end,
            overload_suffix: None,
        };
        match expr.kind() {
            "variable_declaration" => {
                if let Some(var) = declared_variable(expr) {
                    let name = text(var, src)?;
                    return Ok(make(
                        DeclKind::Var,
                        name.clone(),
                        format!("var:{name}"),
                        var,
                    ));
                }
            }
            "assignment_expression" => {
                if let Some(left) = field(expr, "left") {
                    let declared = (left.kind() == "variable_declaration")
                        .then(|| declared_variable(left))
                        .flatten();
                    if let Some(var) = declared {
                        let name = text(var, src)?;
                        return Ok(make(
                            DeclKind::Var,
                            name.clone(),
                            format!("var:{name}"),
                            var,
                        ));
                    }
                    let name = strip_whitespace(&text(left, src)?);
                    return Ok(make(
                        DeclKind::Assign,
                        name.clone(),
                        format!("assign:{name}"),
                        left,
                    ));
                }
            }
            _ => {}
        }
    }
    stmt_unit(item, src)
}

/// The first variable a `my` / `our` / `state` declaration declares.
fn declared_variable(decl: Node) -> Option<Node> {
    let keyword = decl.child(0)?;
    if !matches!(keyword.kind(), "my" | "our" | "state") {
        return None;
    }
    let mut cursor = decl.walk();
    decl.named_children(&mut cursor)
        .find(|c| matches!(c.kind(), "scalar" | "array" | "hash"))
}

/// The key without the `stmt:` prefix (which is also the `name`) of a
/// statement that is not a definition or an assignment.
fn stmt_key(node: Node, src: &[u8]) -> Result<String, ParseError> {
    let node = unwrap_label(node);
    let t = |n: Option<Node>| -> Result<String, ParseError> {
        match n {
            Some(n) => Ok(collapse_ws(&text(n, src)?)),
            None => Ok(String::new()),
        }
    };
    let key = match node.kind() {
        "conditional_statement" | "loop_statement" => {
            let keyword = node.child(0).map(|k| k.kind()).unwrap_or("if");
            format!("{keyword} {}", t(field(node, "condition"))?)
                .trim_end()
                .to_string()
        }
        "for_statement" => {
            let var = t(field(node, "variable"))?;
            let list = t(field(node, "list"))?;
            collapse_ws(&format!("for {var} {list}"))
        }
        "cstyle_for_statement" => {
            let block = field(node, "block").ok_or(ParseError)?;
            let head = std::str::from_utf8(&src[node.start_byte()..block.start_byte()])
                .map_err(|_| ParseError)?;
            collapse_ws(head)
        }
        "phaser_statement" | "class_phaser_statement" => t(field(node, "phase"))?,
        "block_statement" => "block".to_string(),
        "expression_statement" => match first_named(node) {
            Some(expr) => expr_key(unwrap_postfix(expr), src)?,
            None => "expression".to_string(),
        },
        kind => kind.trim_end_matches("_statement").to_string(),
    };
    Ok(key)
}

/// The statement of a postfix `… if COND` / `… for LIST` / `… while COND`.
fn unwrap_postfix(expr: Node) -> Node {
    if matches!(
        expr.kind(),
        "postfix_conditional_expression" | "postfix_loop_expression" | "postfix_for_expression"
    ) {
        first_named(expr).unwrap_or(expr)
    } else {
        expr
    }
}

/// `<callee>` or `<callee>:<first argument>` of a call expression;
/// `expression` for anything that is not a call.
fn expr_key(expr: Node, src: &[u8]) -> Result<String, ParseError> {
    let (callee, arg) = match expr.kind() {
        "ambiguous_function_call_expression" | "function_call_expression" => {
            let f = field(expr, "function").ok_or(ParseError)?;
            (
                strip_whitespace(&text(f, src)?),
                args_first(field(expr, "arguments"), src)?,
            )
        }
        "func1op_call_expression" | "func0op_call_expression" => {
            let f = field(expr, "function").ok_or(ParseError)?;
            (
                strip_whitespace(&text(f, src)?),
                args_first(first_named(expr), src)?,
            )
        }
        "method_call_expression" => (method_chain(expr, src)?, chain_arg(expr, src)?),
        "require_expression" => ("require".to_string(), args_first(first_named(expr), src)?),
        "bareword" => (strip_whitespace(&text(expr, src)?), None),
        _ => return Ok("expression".to_string()),
    };
    if callee.is_empty() {
        return Ok("expression".to_string());
    }
    Ok(match arg {
        Some(arg) => format!("{callee}:{arg}"),
        None => callee,
    })
}

/// The key part of the first argument in `args` (a single argument or a
/// list), if it has one.
fn args_first(args: Option<Node>, src: &[u8]) -> Result<Option<String>, ParseError> {
    let first = args.and_then(|a| {
        if a.kind() == "list_expression" {
            first_named(a)
        } else {
            Some(a)
        }
    });
    Ok(match first {
        Some(a) => first_arg(a, src)?.filter(|s| !s.is_empty()),
        None => None,
    })
}

/// The argument of a method-call chain: looking from the innermost call
/// outwards (a call receiver first, then each method call), the first one
/// whose first argument has a key part.
fn chain_arg(call: Node, src: &[u8]) -> Result<Option<String>, ParseError> {
    let inner = match field(call, "invocant") {
        Some(inv) if inv.kind() == "method_call_expression" => chain_arg(inv, src)?,
        Some(inv)
            if matches!(
                inv.kind(),
                "ambiguous_function_call_expression" | "function_call_expression"
            ) =>
        {
            args_first(field(inv, "arguments"), src)?
        }
        _ => None,
    };
    match inner {
        Some(arg) => Ok(Some(arg)),
        None => args_first(field(call, "arguments"), src),
    }
}

/// A method call's receiver and method names joined by `->`, without the
/// arguments: `__PACKAGE__->meta->make_immutable`.
fn method_chain(call: Node, src: &[u8]) -> Result<String, ParseError> {
    let method = field(call, "method").ok_or(ParseError)?;
    let invocant = field(call, "invocant").ok_or(ParseError)?;
    let recv = match invocant.kind() {
        "method_call_expression" => method_chain(invocant, src)?,
        "ambiguous_function_call_expression" | "function_call_expression" => {
            let f = field(invocant, "function").ok_or(ParseError)?;
            format!("{}()", strip_whitespace(&text(f, src)?))
        }
        _ => strip_whitespace(&text(invocant, src)?),
    };
    Ok(format!("{recv}->{}", strip_whitespace(&text(method, src)?)))
}

/// A call's first argument as part of the key: the content of a string
/// without interpolation, or a bareword / package name.
fn first_arg(arg: Node, src: &[u8]) -> Result<Option<String>, ParseError> {
    match arg.kind() {
        "string_literal" | "interpolated_string_literal" => {
            let mut out = String::new();
            let mut cursor = arg.walk();
            for child in arg.named_children(&mut cursor) {
                if child.kind() != "string_content" {
                    continue;
                }
                let mut inner = child.walk();
                if child
                    .named_children(&mut inner)
                    .any(|c| !matches!(c.kind(), "escape_sequence" | "escaped_delimiter"))
                {
                    return Ok(None);
                }
                out.push_str(&text(child, src)?);
            }
            Ok(Some(collapse_ws(&out)))
        }
        "variable_declaration" => declared_variable(arg).map(|v| text(v, src)).transpose(),
        "autoquoted_bareword" | "bareword" | "package" => {
            Ok(Some(strip_whitespace(&text(arg, src)?)))
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match PerlLanguage.decls(src.as_bytes()) {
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
        PerlLanguage.decls(src.as_bytes()).is_err()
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
    fn header_takes_shebang_package_use_and_moose_calls() {
        let src = "\
#!/usr/bin/perl
# a comment
package Foo::Bar;

use strict;
use warnings;
use 5.010;
use parent 'Base';
use constant PI => 3;
no warnings 'once';
require Carp;
extends 'Base';
with 'Role';
has name => (is => 'ro');

sub f { 1 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 15));
        assert_eq!(d[0].kind, DeclKind::Header);
    }

    #[test]
    fn header_absorbs_simple_statements_between_header_items() {
        let src = "\
package Foo;
use strict;
our $VERSION = '1.0';
our @EXPORT_OK = qw(a b);
my %cache;
use Exporter 'import';

sub f { 1 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 7));
    }

    #[test]
    fn statements_after_the_last_header_item_are_units() {
        let src = "\
use strict;
our $VERSION = '1.0';

sub f { 1 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "var:$VERSION", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 1));
    }

    #[test]
    fn header_pod_between_items_is_inside_the_header() {
        let src = "\
package Foo;

=head1 NAME

Foo

=cut

use strict;

sub f { 1 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 10));
    }

    #[test]
    fn file_without_a_breaker_only_gets_its_leading_run() {
        let src = "\
use strict;
my $x = 1;
use warnings;
print \"hi\";
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "var:$x", "stmt:print:hi"]);
        assert_eq!(range(&d, "header"), (1, 1));
    }

    #[test]
    fn use_after_the_header_rides_into_the_next_unit() {
        let src = "\
use strict;

sub f { 1 }

use Foo;
sub g { 2 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "func:g"]);
        assert_eq!(range(&d, "func:f"), (3, 4));
        assert_eq!(range(&d, "func:g"), (5, 6));
    }

    #[test]
    fn every_kind_of_breaker_ends_the_header() {
        for breaker in [
            "sub f { 1 }",
            "package P { }",
            "{ my $x; }",
            "BEGIN { 1 }",
            "if (1) { 2 }",
            "foreach my $i (1) { 2 }",
            "while (0) { 2 }",
            "class C { }",
        ] {
            let src = format!("use strict;\nour $A = 1;\nuse warnings;\n{breaker}\n");
            let d = check(&src);
            assert_eq!(d[0].kind, DeclKind::Header, "{breaker}");
            assert_eq!(range(&d, "header"), (1, 3), "{breaker}");
        }
    }

    // --- subs and packages ---

    #[test]
    fn subs_of_the_main_package_have_bare_keys() {
        let src = "\
package Foo::Bar;
use strict;

sub new { bless {}, shift }

sub greet { my $s = shift; return 1 }
sub fwd;
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:new", "func:greet", "func:fwd"]);
        assert_eq!(d[1].kind, DeclKind::Func);
        assert_eq!(d[1].name, "new");
        assert_eq!(range(&d, "func:new"), (4, 5));
        assert_eq!(range(&d, "func:fwd"), (7, 7));
    }

    #[test]
    fn sub_without_package_is_main() {
        let d = check("sub f { 1 }\nsub g { 2 }\n");
        assert_eq!(keys(&d), ["func:f", "func:g"]);
    }

    #[test]
    fn qualified_sub_names_are_kept_as_written() {
        let src = "\
package Foo;
use strict;
sub Bar::baz { 1 }
sub Foo::own { 2 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:Bar::baz", "func:Foo::own"]);
        assert_eq!(find(&d, "func:Bar::baz").name, "Bar::baz");
    }

    #[test]
    fn sub_attributes_signatures_and_prototypes_are_not_in_the_key() {
        let d = check("sub a :lvalue { 1 }\nsub b ($x) { 2 }\nsub c($$) { 3 }\n");
        assert_eq!(keys(&d), ["func:a", "func:b", "func:c"]);
    }

    #[test]
    fn sub_pod_and_comment_belong_to_the_following_unit() {
        let src = "\
sub a { 1 }

# about b
sub b { 2 }

=head2 c

doc

=cut

sub c { 3 }
";
        let d = check(src);
        assert_eq!(range(&d, "func:a"), (1, 2));
        assert_eq!(range(&d, "func:b"), (3, 5));
        assert_eq!(range(&d, "func:c"), (6, 12));
    }

    #[test]
    fn package_block_is_a_head_plus_subs() {
        let src = "\
use strict;
package Foo {
    use Moose;
    has a => (is => 'rw');

    sub x { 1 }

    sub y { 2 }
}
sub z { 3 }
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "package:Foo",
                "func:Foo::x",
                "func:Foo::y",
                "func:z"
            ]
        );
        assert_eq!(d[1].kind, DeclKind::Class);
        assert_eq!(d[1].name, "Foo");
        assert_eq!(range(&d, "package:Foo"), (2, 5));
        assert_eq!(range(&d, "func:Foo::x"), (6, 7));
        // The last sub carries the block's closing brace.
        assert_eq!(range(&d, "func:Foo::y"), (8, 9));
        assert_eq!(range(&d, "func:z"), (10, 10));
    }

    #[test]
    fn package_block_without_subs_is_one_unit() {
        let src = "use strict;\npackage Foo {\n    use Moose;\n    has a => (is => 'ro');\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "package:Foo"]);
        assert_eq!(range(&d, "package:Foo"), (2, 5));
    }

    #[test]
    fn statements_between_subs_ride_into_the_next_sub() {
        let src = "\
package Foo {
    sub a { 1 }
    has b => (is => 'ro');
    sub c { 2 }
    __PACKAGE__->meta->make_immutable;
}
";
        let d = check(src);
        assert_eq!(keys(&d), ["package:Foo", "func:Foo::a", "func:Foo::c"]);
        assert_eq!(range(&d, "func:Foo::a"), (2, 2));
        assert_eq!(range(&d, "func:Foo::c"), (3, 6));
    }

    #[test]
    fn package_block_in_the_main_package_keeps_bare_keys() {
        let src = "package Foo;\nuse strict;\npackage Foo::Inner { sub f { 1 } }\n{ package Foo; sub g {} }\nsub h {}\n";
        let d = check(src);
        // One-line blocks fold into their head.
        assert_eq!(
            keys(&d),
            ["header", "package:Foo::Inner", "package:Foo", "func:h"]
        );
    }

    #[test]
    fn bare_block_with_package_is_a_class() {
        let src = "\
use strict;
use Test::More;

{
    package Foo;
    use Moose;
    has a => (is => 'ro');

    sub x { 1 }
    sub y { 2 }
}

{
    package Bar;
    sub z { 3 }
}

ok 1;
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "package:Foo",
                "func:Foo::x",
                "func:Foo::y",
                "package:Bar",
                "func:Bar::z",
                "stmt:ok",
            ]
        );
        assert_eq!(d[1].kind, DeclKind::Class);
        assert_eq!(range(&d, "package:Foo"), (4, 8));
        assert_eq!(range(&d, "func:Foo::x"), (9, 9));
        assert_eq!(range(&d, "func:Foo::y"), (10, 12));
        assert_eq!(range(&d, "package:Bar"), (13, 14));
        assert_eq!(range(&d, "func:Bar::z"), (15, 17));
    }

    #[test]
    fn bare_block_without_package_is_one_stmt() {
        let src = "use strict;\n\n{\n    local $x = 1;\n    sub f { 1 }\n}\n{ package Q; }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "stmt:block", "package:Q"]);
        assert_eq!(d[1].kind, DeclKind::Stmt);
        assert_eq!(range(&d, "stmt:block"), (3, 6));
    }

    #[test]
    fn bare_block_package_with_a_leading_comment() {
        let src = "{\n    # the class\n    package Foo;\n    sub x { 1 }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["package:Foo", "func:Foo::x"]);
        assert_eq!(range(&d, "package:Foo"), (1, 3));
    }

    #[test]
    fn later_package_statement_is_a_class_up_to_the_next_breaker() {
        let src = "\
package Main;
use strict;

sub a { 1 }

package Other;
use parent 'Base';
use constant X => 1;
our $y = 2;

sub b { 2 }

package Third;
sub c { 3 }
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "func:a",
                "package:Other",
                "var:$y",
                "func:Other::b",
                "package:Third",
                "func:Third::c",
            ]
        );
        assert_eq!(d[2].kind, DeclKind::Class);
        assert_eq!(range(&d, "package:Other"), (6, 8));
        assert_eq!(range(&d, "var:$y"), (9, 10));
        assert_eq!(range(&d, "package:Third"), (13, 13));
    }

    #[test]
    fn package_statement_without_a_breaker_absorbs_only_its_leading_run() {
        let src = "use strict;\nsub f {}\npackage B;\nuse X;\nour $v = 1;\nuse Y;\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "package:B", "var:$v"]);
        assert_eq!(range(&d, "package:B"), (3, 4));
        // The trailing `use Y;` rides into the last unit.
        assert_eq!(range(&d, "var:$v"), (5, 6));
    }

    #[test]
    fn package_after_a_breaker_is_not_the_main_package() {
        let src = "use strict;\nBEGIN { 1 }\npackage Foo;\nsub f { 1 }\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["header", "stmt:BEGIN", "package:Foo", "func:Foo::f"]
        );
    }

    #[test]
    fn class_block_and_methods() {
        let src = "\
use v5.38;
use experimental 'class';

class Point 0.1 {
    field $x :param = 0;
    method x { $x }
    sub helper { 1 }
}

class Other;
method m { 1 }
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "class:Point",
                "func:Point::x",
                "func:Point::helper",
                "class:Other",
                "func:Other::m",
            ]
        );
        assert_eq!(d[1].kind, DeclKind::Class);
        assert_eq!(d[1].name, "Point");
        assert_eq!(range(&d, "class:Point"), (4, 5));
        assert_eq!(range(&d, "func:Point::helper"), (7, 9));
    }

    // --- var / assign / stmt ---

    #[test]
    fn declarations_are_vars() {
        let src = "\
sub f { 1 }
our $X = 1;
my ($a, $b) = (1, 2);
our @ISA = ('Base');
my %h;
state $n = 0;
our ($p, $q);
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f", "var:$X", "var:$a", "var:@ISA", "var:%h", "var:$n", "var:$p",
            ]
        );
        assert!(d[1..].iter().all(|d| d.kind == DeclKind::Var));
        assert_eq!(find(&d, "var:@ISA").name, "@ISA");
    }

    #[test]
    fn non_declaring_assignments_are_assigns() {
        let src = "\
sub f { 1 }
*foo = sub { 1 };
$Foo::x = 1;
$ENV{ X } = 1;
$x ||= 2;
@a = (1);
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f",
                "assign:*foo",
                "assign:$Foo::x",
                "assign:$ENV{X}",
                "assign:$x",
                "assign:@a",
            ]
        );
        assert!(d[1..].iter().all(|d| d.kind == DeclKind::Assign));
    }

    #[test]
    fn call_statements_key_on_callee_and_first_argument() {
        let src = "\
sub f { 1 }
subtest 'adds' => sub { ok 1 };
subtest adds => sub { ok 1 };
get '/' => sub { 1 };
ok 1;
done_testing;
foo(\"x\", 2);
Foo::bar('y');
print \"hello $name\";
print STDERR \"oops\";
Foo->new('z');
$obj->run;
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f",
                "stmt:subtest:adds",
                "stmt:subtest:adds#2",
                "stmt:get:/",
                "stmt:ok",
                "stmt:done_testing",
                "stmt:foo:x",
                "stmt:Foo::bar:y",
                "stmt:print",
                "stmt:print:oops",
                "stmt:Foo->new:z",
                "stmt:$obj->run",
            ]
        );
        assert_eq!(find(&d, "stmt:get:/").kind, DeclKind::Stmt);
        assert_eq!(find(&d, "stmt:get:/").name, "get:/");
    }

    #[test]
    fn method_call_chains_key_on_the_chain() {
        let src = "\
sub f { 1 }
__PACKAGE__->meta->make_immutable;
__PACKAGE__->meta->add_attribute('roles' => (is => 'ro'));
Foo->new(1)->run('go');
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f",
                "stmt:__PACKAGE__->meta->make_immutable",
                "stmt:__PACKAGE__->meta->add_attribute:roles",
                "stmt:Foo->new->run:go",
            ]
        );
    }

    #[test]
    fn compound_statements_are_one_stmt_each() {
        let src = "\
sub f { 1 }
if ($x  &&  $y) { sub g { 1 } } elsif ($z) { 2 } else { 3 }
unless ($done) { 1 }
while ($i < 3) { $i++ }
until ($ok) { 1 }
for my $i (1 .. 3) { print $i }
foreach (@list) { 1 }
for (my $i = 0; $i < 3; $i++) { 1 }
BEGIN { 1 }
END { 2 }
LABEL: for my $k (@k) { last LABEL }
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f",
                "stmt:if $x && $y",
                "stmt:unless $done",
                "stmt:while $i < 3",
                "stmt:until $ok",
                "stmt:for $i 1 .. 3",
                "stmt:for @list",
                "stmt:for (my $i = 0; $i < 3; $i++)",
                "stmt:BEGIN",
                "stmt:END",
                "stmt:for $k @k",
            ]
        );
    }

    #[test]
    fn postfix_modifiers_key_on_the_statement_kind() {
        let src = "sub f { 1 }\nwarn(\"x\") if $y;\ndie 'bad' unless $ok;\nprint 'z' for @a;\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["func:f", "stmt:warn:x", "stmt:die:bad", "stmt:print:z"]
        );
    }

    #[test]
    fn other_statements_use_the_expression_word() {
        let d = check("sub f { 1 }\nreturn 1;\n$x + 1;\n");
        assert_eq!(keys(&d), ["func:f", "stmt:expression", "stmt:expression#2"]);
    }

    #[test]
    fn heredoc_bodies_stay_in_their_statement() {
        let src = "\
sub f { 1 }
print <<EOT;
body line
EOT
sub g { 2 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "stmt:print", "func:g"]);
        assert_eq!(range(&d, "stmt:print"), (2, 4));
        assert_eq!(range(&d, "func:g"), (5, 5));
    }

    #[test]
    fn same_name_subs_are_deduped() {
        let d = check("sub f { 1 }\nsub f { 2 }\nsub f { 3 }\n");
        assert_eq!(keys(&d), ["func:f", "func:f#2", "func:f#3"]);
    }

    // --- tail, __END__, POD ---

    #[test]
    fn trailing_true_value_joins_the_previous_unit() {
        for tail in ["1;", "__PACKAGE__;", "\"true\";"] {
            let src = format!("package Foo;\nuse strict;\n\nsub f {{ 1 }}\n\n{tail}\n");
            let d = check(&src);
            assert_eq!(keys(&d), ["header", "func:f"], "{tail}");
            assert_eq!(range(&d, "func:f"), (4, 6), "{tail}");
        }
    }

    #[test]
    fn trailing_true_value_before_end_joins_the_previous_unit() {
        let src = "\
package Foo;
sub f { 1 }

1;

__END__

=head1 NAME

Foo
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f", "stmt:__END__"]);
        assert_eq!(range(&d, "func:f"), (2, 5));
        assert_eq!(range(&d, "stmt:__END__"), (6, 10));
        assert_eq!(find(&d, "stmt:__END__").kind, DeclKind::Stmt);
        assert_eq!(find(&d, "stmt:__END__").name, "__END__");
    }

    #[test]
    fn trailing_true_value_joins_the_header_when_there_is_no_unit() {
        let d = check("package Foo;\nuse strict;\n\n1;\n");
        assert_eq!(keys(&d), ["header"]);
    }

    #[test]
    fn true_value_in_the_middle_is_a_stmt() {
        let d = check("sub f { 1 }\n1;\nsub g { 2 }\n");
        assert_eq!(keys(&d), ["func:f", "stmt:expression", "func:g"]);
    }

    #[test]
    fn lone_true_value_is_a_stmt() {
        let d = check("1;\n");
        assert_eq!(keys(&d), ["stmt:expression"]);
    }

    #[test]
    fn data_section_is_one_stmt() {
        let src = "sub f { 1 }\n\n__DATA__\nraw data\nmore\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "stmt:__DATA__"]);
        assert_eq!(range(&d, "stmt:__DATA__"), (3, 5));
    }

    #[test]
    fn end_marker_after_a_header_only_file() {
        let d = check("use strict;\n__END__\ndata\n");
        assert_eq!(keys(&d), ["header", "stmt:__END__"]);
    }

    #[test]
    fn pod_after_the_last_unit_belongs_to_it() {
        let src = "sub f { 1 }\n\n=head1 NAME\n\nx\n\n=cut\n";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f"]);
        assert_eq!(range(&d, "func:f"), (1, 7));
    }

    // --- errors, names, dispatch ---

    #[test]
    fn syntax_error_degrades_to_parse_error() {
        assert!(is_parse_error("sub f {\n  my $x = ;\n}\n"));
        assert!(is_parse_error("select * from t where x = 1;\n"));
    }

    #[test]
    fn invalid_utf8_and_nul_are_parse_errors() {
        assert!(PerlLanguage.decls(b"sub f {}\n\xff").is_err());
        assert!(PerlLanguage.decls(b"sub f {}\0\n").is_err());
    }

    #[test]
    fn name_spans_point_at_the_name() {
        let src = "package Foo;\nsub greet { 1 }\nour $VERSION = 1;\n";
        let d = check(src);
        let span = find(&d, "func:greet").name_span.unwrap();
        assert_eq!((span.line, span.start_char, span.end_char), (2, 4, 9));
        let span = find(&d, "var:$VERSION").name_span.unwrap();
        assert_eq!((span.line, span.start_char, span.end_char), (3, 4, 12));
        assert!(d[0].name_span.is_none());
    }

    #[test]
    fn crlf_files_partition() {
        let src = "package Foo;\r\nuse strict;\r\n\r\nsub f {\r\n  1\r\n}\r\n1;\r\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
    }

    #[test]
    fn outline_dispatches_perl_extensions() {
        for path in ["a.pl", "A/B.pm", "t/x.t", "Makefile.PL", "app.psgi"] {
            assert!(
                matches!(outline(path, b"sub f { 1 }\n"), Outline::Decls(_)),
                "{path}"
            );
        }
    }

    #[test]
    fn same_line_units_fold_together() {
        let d = check("sub a { 1 } sub b { 2 }\nsub c { 3 }\n");
        assert_eq!(keys(&d), ["func:a", "func:c"]);
    }

    #[test]
    fn hash_is_over_the_exact_bytes() {
        let a = check("sub f { 1 }\n");
        let b = check("sub f { 2 }\n");
        assert_ne!(a[0].hash, b[0].hash);
        assert_eq!(a[0].hash, check("sub f { 1 }\n")[0].hash);
    }

    // --- review fixes (c1-c7) ---

    #[test]
    fn later_package_statements_inside_a_block_are_class_heads() {
        let src = "\
{
    package Baz;
    use Moose;
    sub c { 1 }

    package Qux;
    use parent 'Base';
    our $v = 1;
    sub d { 2 }
}
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["package:Baz", "func:Baz::c", "package:Qux", "func:Qux::d"]
        );
        assert_eq!(d[2].kind, DeclKind::Class);
        assert_eq!(range(&d, "package:Qux"), (6, 7));
        assert_eq!(range(&d, "func:Qux::d"), (8, 10));
    }

    #[test]
    fn later_package_statement_in_a_package_block_and_as_the_last_unit() {
        let src = "\
package Foo {
    sub a { 1 }
    package Bar;
    use X;
}
sub z { 3 }
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["package:Foo", "func:Foo::a", "package:Bar", "func:z"]
        );
        // The block's closing brace belongs to its last unit.
        assert_eq!(range(&d, "package:Bar"), (3, 5));
    }

    #[test]
    fn shebang_is_a_header_item() {
        let d = check("#!/usr/bin/perl\n\nsub f { 1 }\n");
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 2));
        assert_eq!(range(&d, "func:f"), (3, 3));
    }

    #[test]
    fn shebang_alone_is_the_header_of_a_file_without_a_breaker() {
        let d = check("#!/usr/bin/env perl\nmy $x = 1;\nprint $x;\n");
        assert_eq!(keys(&d), ["header", "var:$x", "stmt:print"]);
        assert_eq!(range(&d, "header"), (1, 1));
    }

    #[test]
    fn a_comment_that_is_not_a_shebang_does_not_make_a_header() {
        let d = check("# comment\nsub f { 1 }\n");
        assert_eq!(keys(&d), ["func:f"]);
        let d = check("\n#!/usr/bin/perl\nsub f { 1 }\n");
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "header"), (1, 1));
    }

    #[test]
    fn declared_variable_is_the_first_argument() {
        let src = "\
sub f { 1 }
Readonly::Scalar my $X => 1;
Readonly::Hash my %LOGIC_OPS => (a => 1);
const my $Y => 2;
Readonly our @L => (1);
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f",
                "stmt:Readonly::Scalar:$X",
                "stmt:Readonly::Hash:%LOGIC_OPS",
                "stmt:const:$Y",
                "stmt:Readonly:@L",
            ]
        );
    }

    #[test]
    fn method_chain_argument_comes_from_the_innermost_call_that_has_one() {
        let src = "\
sub f { 1 }
$t->get_ok('/foo')->status_is(200)->content_is('x');
$t->get_ok->status_is(200)->content_is('x');
foo('a')->bar('b');
foo()->bar('b');
$t->get_ok($u)->status_is(200);
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:f",
                "stmt:$t->get_ok->status_is->content_is:/foo",
                "stmt:$t->get_ok->status_is->content_is:x",
                "stmt:foo()->bar:a",
                "stmt:foo()->bar:b",
                "stmt:$t->get_ok->status_is",
            ]
        );
    }

    #[test]
    fn escaped_delimiter_is_not_an_interpolation() {
        let d = check("sub f { 1 }\nis 'a\\'b', 1;\nis \"x\\ty\", 1;\nis \"x $y\", 1;\n");
        assert_eq!(
            keys(&d),
            ["func:f", "stmt:is:a\\'b", "stmt:is:x\\ty", "stmt:is"]
        );
    }

    #[test]
    fn postfix_modifiers_keep_the_kind_of_an_assignment_or_declaration() {
        let src = "\
sub f { 1 }
my $z = 2 unless $q;
$h{$_} = 1 for qw(a b);
our $w = 3 if $c;
";
        let d = check(src);
        assert_eq!(keys(&d), ["func:f", "var:$z", "assign:$h{$_}", "var:$w"]);
        assert_eq!(find(&d, "var:$z").kind, DeclKind::Var);
        assert_eq!(find(&d, "assign:$h{$_}").kind, DeclKind::Assign);
    }

    #[test]
    fn byte_order_mark_is_accepted() {
        let src = "\u{feff}package Foo;\nuse strict;\nsub f { 1 }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        let src = "\u{feff}#!/usr/bin/perl\nsub f { 1 }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
    }

    #[test]
    fn local_assignment_is_an_assign() {
        let d = check("sub f { 1 }\nlocal $x = 1;\nlocal $SIG{ALRM} = sub { 1 };\n");
        assert_eq!(
            keys(&d),
            ["func:f", "assign:local$x", "assign:local$SIG{ALRM}"]
        );
    }

    #[test]
    fn heredoc_in_a_header_item_and_in_a_package_block() {
        let src = "\
use constant DOC => <<EOT;
text
EOT
use strict;

package Foo {
    my $t = <<EOT;
body
EOT
    sub a { 1 }
}
sub z { 2 }
";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "package:Foo", "func:Foo::a", "func:z"]);
        assert_eq!(range(&d, "header"), (1, 5));
        assert_eq!(range(&d, "package:Foo"), (6, 9));
        assert_eq!(range(&d, "func:Foo::a"), (10, 11));
    }

    #[test]
    fn true_value_before_trailing_pod_without_end_marker() {
        let src = "package Foo;\nsub f { 1 }\n\n1;\n\n=head1 NAME\n\nFoo\n\n=cut\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "func:f"]);
        assert_eq!(range(&d, "func:f"), (2, 10));
    }

    #[test]
    fn qualified_sub_in_a_non_main_package() {
        let src = "\
package Main;
use strict;
package Other;
sub Foo::bar { 1 }
sub baz { 2 }
{
    package Third;
    sub Foo::qux { 3 }
}
";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "package:Other",
                "func:Foo::bar",
                "func:Other::baz",
                "package:Third",
                "func:Foo::qux"
            ]
        );
    }

    #[test]
    fn repeated_package_blocks_of_the_same_name_are_deduped() {
        let src = "package Foo {\n    sub a { 1 }\n}\npackage Foo {\n    sub b { 2 }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["package:Foo", "func:Foo::a", "package:Foo#2", "func:Foo::b"]
        );
    }
}
