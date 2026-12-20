//! Java declaration extraction via `tree-sitter-java` (docs/design.md §4,
//! "Java", Issue #269).
//!
//! `.java` (case-sensitive, like every other extension — see
//! [`crate::is_java_path`]).
//!
//! ## Unit boundaries
//!
//! Units come from `program`'s own top-level nodes. The nodes this module
//! steps *into* are `class_declaration`, `enum_declaration` and
//! `record_declaration`: each splits into a head unit plus one unit per
//! member unit ([`build_type_units`]), the same head/member shape
//! [`swift`](crate::swift) uses for its types and [`typescript`](crate::typescript)
//! for a class: the head runs from the type's first line through the last
//! non-unit member (a field, an initializer block, an enum constant, ...)
//! before the first member unit, or the body's opening `{` if there's none;
//! the last member unit owns the type's closing `}`. A type with no member
//! units at all is one unit. Nested classes / enums / records split the same
//! way, recursively, with the outer type's name prefixed to every name and
//! key inside (`class:Outer.Inner`, `method:Outer.Inner.f`). An
//! `interface_declaration` / `annotation_type_declaration` is always one
//! unit (like a Rust trait), nested or not, and nothing inside a method
//! body is ever looked at (local and anonymous classes never become units).
//!
//! Member units are `method_declaration`, `constructor_declaration` and
//! `compact_constructor_declaration` ([`DeclKind::Method`], `Type.name`; a
//! constructor is named after its type, `Type.Type`), a nested class / enum
//! / record, and a nested interface. Everything else inside a type body
//! (fields, `static {}` / `{}` initializer blocks, enum constants with their
//! bodies) is "head-ish": it extends the head while it precedes the first
//! member unit, and otherwise just rides along into whichever member unit
//! follows (or the last one, if nothing follows). An enum's members sit in
//! a separate `enum_body_declarations` node after its constants; it is
//! flattened into the same list.
//!
//! At the top level: `package` and `import` declarations are header-ish
//! while they precede the first unit (the header ends at the last of them),
//! and ride along into the next unit when they come later. Units are a type
//! (above), an interface, a top-level `method_declaration` (a compact source
//! file's `void main() {}`, [`DeclKind::Func`], `func:main`), and
//! `module_declaration` (`module-info.java`, [`DeclKind::Module`], one unit).
//! A top-level field is not a unit: it rides into the next one (into the
//! previous one if it comes last). Anything else (a comment, a stray `;`)
//! never becomes a unit and rides along into the next one.
//!
//! ## Keys
//!
//! Modifiers, annotations and type parameters never reach a key — only the
//! name field is read. **Overloads**: a method/constructor key is just its
//! name, unless two or more units end up with the same key — then every one
//! of them gets its parameter types appended (`method:C.add(String,int)`,
//! `method:C.add()`), see [`apply_overload_types`]. Whatever still collides
//! after that is left to [`dedupe_keys`](crate::dedupe_keys)'s `#2`. `name`
//! never carries the types. The method's own type parameters appearing in
//! those types are replaced by their erasure (`<T extends Number> f(List<T>)`
//! → `f(List<Number>)`, no bound → `Object`), a compact constructor uses its
//! record's component types, and a top-level method of a compact source file
//! is a `func` (`func:main`) overloaded within the top level as one scope.
//!
//! ## Syntax errors
//!
//! An `ERROR` / `MISSING` node anywhere in the tree is a [`ParseError`]
//! (the file degrades to a single unit, like Go).
//!
//! ## Same-line join
//!
//! A unit starting on the line the previous one syntactically ends on folds
//! into it ([`partition::merge_same_line`]), as for TypeScript and Rust.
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
        .set_language(&tree_sitter_java::LANGUAGE.into())
        .expect("tree-sitter-java grammar failed to load");
    parser
}

/// Rules for [`member_span`](crate::member_span): member declaration kinds
/// and the kinds the ancestor walk must not climb out of.
const MEMBERS: crate::member::MemberTable = crate::member::MemberTable {
    kinds: &[
        "field_declaration",
        "constant_declaration",
        "method_declaration",
        "constructor_declaration",
        "compact_constructor_declaration",
        "enum_constant",
        "class_declaration",
        "interface_declaration",
        "enum_declaration",
        "record_declaration",
        "annotation_type_declaration",
        "annotation_type_element_declaration",
    ],
    stops: &[
        "formal_parameters",
        "block",
        "constructor_body",
        "lambda_expression",
        "type_parameters",
    ],
    tolerate_errors: None,
    anchor: crate::member::same_node,
    hoisted_comment_lists: &[],
    end_line: crate::member::node_end_line,
    stop_edge: crate::member::no_stop_edge,
};

/// Rules for [`type_span`](crate::type_span): the type declaration kinds.
const TYPES: crate::type_decl::TypeTable = crate::type_decl::TypeTable {
    kinds: &[
        "class_declaration",
        "interface_declaration",
        "enum_declaration",
        "record_declaration",
        "annotation_type_declaration",
    ],
    name: crate::type_decl::name_field,
    tolerate_errors: None,
    end_line: crate::partition::end_line,
};

/// The identifier naming the call `node` makes, if it makes one a call mark
/// follows (docs/design.md §72). A `method_invocation` is named by its `name`
/// field (`a.b(x)`, `Outer.super.f()`, `Collections.<T>emptyList()` all name
/// the method). An `object_creation_expression` is named by its type: a
/// `type_identifier`, the last `type_identifier` directly under a
/// `scoped_type_identifier` (`new a.b.Foo()`), or the same for the first child
/// of a `generic_type` (`new Foo<>()`, `new a.Foo<T>()`). A primitive or any
/// other type is not named. `this(...)`/`super(...)`, method references,
/// annotations, enum constants and array creations are not picked.
fn java_call_name(node: Node) -> Option<Node> {
    match node.kind() {
        "method_invocation" => node.child_by_field_name("name"),
        "object_creation_expression" => {
            let ty = node.child_by_field_name("type")?;
            match ty.kind() {
                "type_identifier" => Some(ty),
                "scoped_type_identifier" => last_type_identifier(ty),
                "generic_type" => {
                    let first = ty.named_child(0)?;
                    match first.kind() {
                        "type_identifier" => Some(first),
                        "scoped_type_identifier" => last_type_identifier(first),
                        _ => None,
                    }
                }
                _ => None,
            }
        }
        _ => None,
    }
}

/// The last direct child of `scoped` that is a `type_identifier`.
fn last_type_identifier(scoped: Node) -> Option<Node> {
    let mut cursor = scoped.walk();
    scoped
        .children(&mut cursor)
        .filter(|c| c.kind() == "type_identifier")
        .last()
}

/// [`crate::Language`] implementation for Java, backed by
/// `tree-sitter-java`.
pub struct JavaLanguage;

impl crate::Language for JavaLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_java::LANGUAGE.into())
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
            java_call_name,
        )
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        partition::validate_text(src)?;

        let tree = PARSER
            .with(|p| p.borrow_mut().parse(src, None))
            .ok_or(ParseError)?;
        let root = tree.root_node();
        if root.kind() != "program" || root.has_error() {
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
}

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
    /// along into the next unit afterwards (a `package` / `import` at the
    /// top level, a field or enum constant in a type body).
    HeaderIsh(Node<'a>),
    /// A comment or anything else that simply rides along into the next
    /// unit.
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
        "line_comment" | "block_comment" => Ok(Item::Skip),
        "class_declaration" | "enum_declaration" | "record_declaration" => Ok(Item::Units(
            build_type_units(node, scope.prefix(), src, depth)?,
        )),
        "interface_declaration" | "annotation_type_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = format!("{}{}", scope.prefix(), text(name_node, src)?);
            let key = format!("interface:{name}");
            Ok(Item::Units(vec![RawUnit::simple(
                DeclKind::Interface,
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
        "package_declaration" | "import_declaration" => Ok(Item::HeaderIsh(node)),
        // A compact source file's `void main() {}` (JEP 512).
        "method_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let key = format!("func:{name}");
            let mut unit =
                RawUnit::simple(DeclKind::Func, name, key, maybe_span(name_node, src), node);
            unit.overload_suffix = Some(parameter_types(node, src)?);
            Ok(Item::Units(vec![unit]))
        }
        "module_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = type_text(name_node, src, &HashMap::new())?;
            let key = format!("module:{name}");
            Ok(Item::Units(vec![RawUnit::simple(
                DeclKind::Module,
                name,
                key,
                maybe_span(name_node, src),
                node,
            )]))
        }
        _ => Ok(Item::Skip),
    }
}

fn classify_member<'a>(node: Node<'a>, prefix: &str, src: &[u8]) -> Result<Item<'a>, ParseError> {
    match node.kind() {
        "method_declaration" | "constructor_declaration" | "compact_constructor_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = format!("{prefix}{}", text(name_node, src)?);
            let key = format!("method:{name}");
            let mut unit = RawUnit::simple(
                DeclKind::Method,
                name,
                key,
                maybe_span(name_node, src),
                node,
            );
            // A compact constructor is the canonical one: it takes the record's
            // components.
            let signature = match node.kind() {
                "compact_constructor_declaration" => node
                    .parent()
                    .and_then(|body| body.parent())
                    .filter(|r| r.kind() == "record_declaration")
                    .ok_or(ParseError)?,
                _ => node,
            };
            unit.overload_suffix = Some(parameter_types(signature, src)?);
            Ok(Item::Units(vec![unit]))
        }
        // A field, an initializer block, an enum constant, ...
        _ => Ok(Item::HeaderIsh(node)),
    }
}

/// The classification recurses once per nesting level of the *declarations*
/// (a class in a class), which is a handful in real code. Anything deeper is
/// not a file worth splitting (and would eat the stack), so it is a
/// [`ParseError`] (the same limit as the other splitters). The walk over
/// a type node ([`type_text`]) is iterative instead (docs/design.md,
/// "構文木のたどり方（スタック）", #504). The top-level list of siblings is
/// level 0.
const MAX_NESTING: usize = 100;

/// Classifies a flat list of siblings (`program`'s children, or a type
/// body's) into a header/head end candidate plus the scope's flattened
/// units. The candidate is the end of the last header-ish item before the
/// first unit, clamped to end before that unit's own line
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
            Item::HeaderIsh(_) | Item::Skip => {}
        }
    }
    let header_end = match raw_units.first() {
        Some(first) => header_end_candidate.and_then(|end| clamp_header_end(end, first.start_line)),
        None => header_end_candidate,
    };
    Ok((header_end, raw_units))
}

/// A type body's members, in source order. An enum's members sit in an
/// `enum_body_declarations` node after its constants; its children are
/// spliced in place (with its leading `;`) so the list is as flat as a class body's.
fn body_members<'a>(body: Node<'a>) -> Vec<Node<'a>> {
    let mut cursor = body.walk();
    let mut members = Vec::new();
    for child in body.named_children(&mut cursor) {
        if child.kind() == "enum_body_declarations" {
            // The `;` ending the constants is an anonymous first child; it
            // rides with the constants (head-ish).
            let mut inner = child.walk();
            members.extend(
                child
                    .children(&mut inner)
                    .filter(|c| c.is_named() || c.kind() == ";"),
            );
        } else {
            members.push(child);
        }
    }
    members
}

/// Splits a `class_declaration` / `enum_declaration` / `record_declaration`
/// into its head plus member units — see this module's doc. `prefix` is the
/// enclosing type's name plus `.` (empty at the top level).
fn build_type_units(
    node: Node,
    prefix: &str,
    src: &[u8],
    depth: usize,
) -> Result<Vec<RawUnit>, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let type_name = format!("{prefix}{}", text(name_node, src)?);
    let key = format!("class:{type_name}");

    let body = field(node, "body").ok_or(ParseError)?;
    let opening_brace_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;
    let members = body_members(body);

    let inner = Scope::Type {
        prefix: format!("{type_name}."),
    };
    let (head_end_candidate, mut inner_units) = classify_scope(&members, src, &inner, depth + 1)?;

    let mut head = RawUnit {
        kind: DeclKind::Class,
        name: type_name,
        key,
        name_span: maybe_span(name_node, src),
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

/// A method/constructor's (or record's, for its components) parameter types
/// in `(A,B...)` form, or `()` with no parameters. Each type is its source
/// text without annotations, comments and whitespace; a varargs parameter
/// ends in `...`, and a C-style `String a[]` gains its `[]`. A receiver
/// parameter (`Foo this`) isn't a parameter and is skipped. The node's own
/// type parameters are replaced by their erasure ([`erasures`]).
fn parameter_types(node: Node, src: &[u8]) -> Result<String, ParseError> {
    let subst = erasures(node, src)?;
    let mut out = Vec::new();
    if let Some(params) = field(node, "parameters") {
        let mut cursor = params.walk();
        for param in params.named_children(&mut cursor) {
            match param.kind() {
                "formal_parameter" => {
                    let ty = field(param, "type").ok_or(ParseError)?;
                    let mut t = type_text(ty, src, &subst)?;
                    if let Some(dims) = field(param, "dimensions") {
                        t.push_str(&type_text(dims, src, &subst)?);
                    }
                    out.push(t);
                }
                "spread_parameter" => {
                    let mut inner = param.walk();
                    let ty = param
                        .named_children(&mut inner)
                        .find(|c| {
                            !matches!(
                                c.kind(),
                                "modifiers"
                                    | "annotation"
                                    | "marker_annotation"
                                    | "variable_declarator"
                                    | "line_comment"
                                    | "block_comment"
                            )
                        })
                        .ok_or(ParseError)?;
                    out.push(format!("{}...", type_text(ty, src, &subst)?));
                }
                _ => {}
            }
        }
    }
    Ok(format!("({})", out.join(",")))
}

/// Each of `node`'s own type parameters mapped to its erasure: the first
/// bound with its type arguments dropped (`T extends Comparable<? super K>`
/// → `Comparable`), or `Object` with no bound. A bound that is itself one of
/// the type parameters (`U extends T`) resolves through it. Empty for a node
/// with no type parameters.
fn erasures(node: Node, src: &[u8]) -> Result<HashMap<String, String>, ParseError> {
    let mut raw: Vec<(String, String)> = Vec::new();
    // Only a method's or constructor's own type parameters: a record's
    // belong to the type (its compact constructor takes the components as
    // written).
    let own = matches!(
        node.kind(),
        "method_declaration" | "constructor_declaration"
    );
    if let Some(tps) = field(node, "type_parameters").filter(|_| own) {
        let mut cursor = tps.walk();
        for tp in tps.named_children(&mut cursor) {
            if tp.kind() != "type_parameter" {
                continue;
            }
            let name = find_child_kind(tp, "type_identifier").ok_or(ParseError)?;
            let bound = match find_child_kind(tp, "type_bound") {
                Some(b) => {
                    let mut inner = b.walk();
                    let first = b
                        .named_children(&mut inner)
                        .find(|c| !matches!(c.kind(), "line_comment" | "block_comment"));
                    match first {
                        Some(t) => strip_type_arguments(&type_text(t, src, &HashMap::new())?),
                        None => "Object".to_string(),
                    }
                }
                None => "Object".to_string(),
            };
            raw.push((text(name, src)?, bound));
        }
    }
    let mut out = HashMap::new();
    for (name, bound) in &raw {
        let mut erased = bound.clone();
        for _ in 0..raw.len() {
            match raw.iter().find(|(n, _)| *n == erased) {
                Some((_, next)) if *next != erased => erased = next.clone(),
                _ => break,
            }
        }
        out.insert(name.clone(), erased);
    }
    Ok(out)
}

/// `s` without any `<...>` type argument list (nested ones included).
fn strip_type_arguments(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0usize;
    for c in s.chars() {
        match c {
            '<' => depth += 1,
            '>' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    out
}

/// A type node's text with annotations and comments dropped and
/// whitespace removed (`Map<String, ?>` → `Map<String,?>`,
/// `@Nullable String` → `String`). A plain type name found in `subst` (the
/// method's own type parameters) is replaced by its erasure.
fn type_text(
    node: Node,
    src: &[u8],
    subst: &HashMap<String, String>,
) -> Result<String, ParseError> {
    // An explicit stack, not a recursion: a type can nest tens of thousands
    // of levels (docs/design.md, "構文木のたどり方（スタック）", #504). Each
    // entry carries whether its parent is a `scoped_type_identifier` (a
    // qualified name), since `Node::parent` walks down from the root and is
    // quadratic on a deep type. Children are pushed in reverse so the text
    // comes out in source order.
    let mut out = String::new();
    let mut stack = vec![(node, false)];
    while let Some((node, qualified)) = stack.pop() {
        match node.kind() {
            "annotation" | "marker_annotation" | "line_comment" | "block_comment" => {}
            _ if node.child_count() == 0 => {
                let t = strip_whitespace(&text(node, src)?);
                match subst.get(&t) {
                    Some(erased) if node.kind() == "type_identifier" && !qualified => {
                        out.push_str(erased)
                    }
                    _ => out.push_str(&t),
                }
            }
            kind => {
                let scoped = kind == "scoped_type_identifier";
                let mut cursor = node.walk();
                let children: Vec<Node> = node.children(&mut cursor).collect();
                stack.extend(children.into_iter().rev().map(|c| (c, scoped)));
            }
        }
    }
    Ok(out)
}

/// Appends each method/constructor unit's parameter types to its key when
/// more than one unit shares that key (docs/design.md §4, "Java",
/// overloads). Runs after the same-line join so a unit that folded into
/// its neighbor doesn't count.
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
        match JavaLanguage.decls(src.as_bytes()) {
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
    fn package_and_imports_only_is_a_single_header() {
        let src = "// Copyright\npackage a.b;\n\nimport java.util.List;\nimport static a.B.c;\n";
        let d = check(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].end_line, 5);
    }

    #[test]
    fn header_runs_through_the_last_import_and_its_blank_lines() {
        let src =
            "/* License */\npackage a;\n\nimport b.C;\nimport d.*;\n\n/** Doc */\nclass A {}\n";
        let d = check(src);
        let h = find(&d, "header");
        assert_eq!((h.start_line, h.end_line), (1, 6));
        assert_eq!(h.name, "");
        assert_eq!(h.name_span, None);
        assert_eq!(range(&d, "class:A"), (7, 8), "the Javadoc rides with A");
    }

    #[test]
    fn no_package_or_import_means_no_header_decl() {
        let d = check("class A {}\n");
        assert_eq!(keys(&d), ["class:A"]);
    }

    #[test]
    fn leading_comment_without_package_goes_to_the_first_unit() {
        let d = check("// comment\nclass A {}\n");
        assert_eq!(keys(&d), ["class:A"]);
        assert_eq!(range(&d, "class:A"), (1, 2));
    }

    #[test]
    fn import_sharing_a_line_with_the_first_unit_is_clamped() {
        let src = "import a.A;\nimport b.B; class C {}\n";
        let d = check(src);
        assert_eq!(range(&d, "header"), (1, 1));
        assert_eq!(range(&d, "class:C"), (2, 2));
    }

    // --- types ---

    #[test]
    fn class_splits_into_head_and_members() {
        let src = "package p;\n\npublic class Box<T> extends Base implements I {\n    private int n;\n    static { init(); }\n\n    public Box() {}\n\n    /** Draws. */\n    @Override\n    public <U> U draw(U u) throws E {\n        return u;\n    }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["header", "class:Box", "method:Box.Box", "method:Box.draw"]
        );
        let head = find(&d, "class:Box");
        assert_eq!((head.kind, head.name.as_str()), (DeclKind::Class, "Box"));
        assert_eq!((head.start_line, head.end_line), (3, 6));
        let ctor = find(&d, "method:Box.Box");
        assert_eq!(
            (ctor.kind, ctor.name.as_str()),
            (DeclKind::Method, "Box.Box")
        );
        assert_eq!((ctor.start_line, ctor.end_line), (7, 8));
        assert_eq!(
            range(&d, "method:Box.draw"),
            (9, 14),
            "Javadoc and annotation ride with the method; the class's closing brace too"
        );
    }

    #[test]
    fn type_without_member_units_is_one_unit() {
        let src = "class A {\n    int x;\n    static int y = 1;\n}\n\nclass B {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "class:B"]);
        assert_eq!(range(&d, "class:A"), (1, 5));
    }

    #[test]
    fn several_top_level_types_in_one_file() {
        let src = "package p;\n\nclass A {\n    void a() {}\n}\n\nenum E { X }\n\ninterface I {}\n\nrecord R(int x) {}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "header",
                "class:A",
                "method:A.a",
                "class:E",
                "interface:I",
                "class:R"
            ]
        );
        assert_eq!(find(&d, "class:E").kind, DeclKind::Class);
        assert_eq!(find(&d, "class:R").kind, DeclKind::Class);
    }

    #[test]
    fn nested_types_split_recursively_with_outer_names() {
        let src = "class Outer {\n    int x;\n\n    static class Inner {\n        int y;\n\n        void f() {}\n    }\n\n    void g() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Outer",
                "class:Outer.Inner",
                "method:Outer.Inner.f",
                "method:Outer.g"
            ]
        );
        assert_eq!(range(&d, "class:Outer"), (1, 3));
        assert_eq!(find(&d, "class:Outer.Inner").name, "Outer.Inner");
        assert_eq!(range(&d, "class:Outer.Inner"), (4, 6));
        assert_eq!(range(&d, "method:Outer.Inner.f"), (7, 9));
        assert_eq!(range(&d, "method:Outer.g"), (10, 11));
    }

    #[test]
    fn deeply_nested_enum_and_record_split_too() {
        let src = "class A {\n    enum E {\n        X;\n        void f() {}\n    }\n    record R(int x) {\n        R {\n        }\n    }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:A",
                "class:A.E",
                "method:A.E.f",
                "class:A.R",
                "method:A.R.R"
            ]
        );
    }

    #[test]
    fn interface_is_one_unit_never_split() {
        let src = "public interface I<T> extends J {\n    int X = 1;\n    void a();\n    default void b() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["interface:I"]);
        let i = find(&d, "interface:I");
        assert_eq!((i.kind, i.name.as_str()), (DeclKind::Interface, "I"));
    }

    #[test]
    fn annotation_type_is_an_interface_unit() {
        let src = "@Retention(RetentionPolicy.RUNTIME)\npublic @interface Marker {\n    String value() default \"\";\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["interface:Marker"]);
        assert_eq!(find(&d, "interface:Marker").kind, DeclKind::Interface);
    }

    #[test]
    fn nested_interface_and_annotation_type_are_one_unit_each() {
        let src = "class C {\n    interface I {\n        void a();\n    }\n\n    @interface A {\n        int n();\n    }\n\n    void f() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "interface:C.I", "interface:C.A", "method:C.f"]
        );
        assert_eq!(range(&d, "interface:C.I"), (2, 5));
        assert_eq!(range(&d, "interface:C.A"), (6, 9));
    }

    #[test]
    fn enum_constants_and_their_bodies_are_head_ish() {
        let src = "enum Op {\n    ADD {\n        int apply(int a) { return a; }\n    },\n    SUB;\n\n    private final int n = 1;\n\n    abstract int apply(int a);\n\n    static Op of(String s) { return ADD; }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:Op", "method:Op.apply", "method:Op.of"],
            "the constants' body method is not a unit"
        );
        assert_eq!(range(&d, "class:Op"), (1, 8));
        assert_eq!(range(&d, "method:Op.apply"), (9, 10));
    }

    #[test]
    fn enum_without_members_is_one_unit() {
        let src = "enum Color {\n    RED,\n    GREEN;\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:Color"]);
    }

    #[test]
    fn record_with_compact_constructor_and_methods() {
        let src = "public record Point(int x, int y) implements P {\n    static final Point ORIGIN = new Point(0, 0);\n\n    public Point {\n        if (x < 0) throw new IllegalArgumentException();\n    }\n\n    public Point(int x) {\n        this(x, 0);\n    }\n\n    double dist() { return 0; }\n}\n";
        let d = check(src);
        let ctor = find(&d, "method:Point.Point(int,int)");
        assert_eq!(ctor.name, "Point.Point");
        assert_eq!(ctor.kind, DeclKind::Method);
        assert_eq!((ctor.start_line, ctor.end_line), (4, 7));
        assert_eq!(range(&d, "class:Point"), (1, 3));
        assert!(d.iter().any(|x| x.key == "method:Point.Point(int)"));
        assert!(d.iter().any(|x| x.key == "method:Point.dist"));
    }

    #[test]
    fn record_with_only_a_compact_constructor() {
        let src = "record R(int x) {\n    R {\n        assert x > 0;\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:R", "method:R.R"]);
    }

    #[test]
    fn sealed_and_generic_modifiers_stay_out_of_keys() {
        let src = "public sealed abstract class Shape<T extends Number> permits Circle {\n    protected abstract <R> R accept(Visitor<R> v);\n\n    public static synchronized final void f() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:Shape", "method:Shape.accept", "method:Shape.f"]
        );
    }

    #[test]
    fn one_line_type_is_one_unit() {
        let src = "class A { int x; void f() {} }\nclass B { void g() {} void h() {} }\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "class:B"]);
        assert_eq!(range(&d, "class:A"), (1, 1));
    }

    #[test]
    fn class_head_and_member_sharing_a_line() {
        let src = "class A {\n    int x; void f() {}\n    void g() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.f", "method:A.g"]);
        assert_eq!(
            range(&d, "class:A"),
            (1, 1),
            "clamped above the shared line"
        );
        assert_eq!(range(&d, "method:A.f"), (2, 2));
    }

    // --- non-unit members ---

    #[test]
    fn fields_and_initializers_attach_by_position() {
        let src = "class A {\n    int a;\n    static { a = 1; }\n\n    void f() {}\n\n    int b;\n    { b = 2; }\n\n    void g() {}\n\n    int c;\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.f", "method:A.g"]);
        assert_eq!(
            range(&d, "class:A"),
            (1, 4),
            "leading field and static block"
        );
        assert_eq!(range(&d, "method:A.f"), (5, 6));
        assert_eq!(
            range(&d, "method:A.g"),
            (7, 13),
            "the field and block before g ride with g; the trailing field and closing brace too"
        );
    }

    #[test]
    fn trailing_field_after_a_nested_type_goes_to_its_last_member() {
        let src = "class Outer {\n    static class In {\n        void f() {}\n    }\n\n    int tail;\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:Outer", "class:Outer.In", "method:Outer.In.f"]
        );
        assert_eq!(range(&d, "method:Outer.In.f"), (3, 7));
    }

    #[test]
    fn local_and_anonymous_classes_are_not_units() {
        let src = "class A {\n    void f() {\n        class Local {\n            void h() {}\n        }\n        Runnable r = new Runnable() {\n            public void run() {}\n        };\n        Runnable q = () -> {};\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.f"]);
    }

    // --- javadoc and annotations ---

    #[test]
    fn javadoc_and_annotations_attach_to_the_following_declaration() {
        let src = "/** Type doc. */\n@Deprecated\n@SuppressWarnings(\"x\")\npublic class A {\n    /** Field. */\n    int n;\n\n    // line\n    /* block */\n    @Override\n    @Nullable\n    public String toString() { return null; }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.toString"]);
        assert_eq!(range(&d, "class:A"), (1, 7));
        assert_eq!(range(&d, "method:A.toString"), (8, 13));
    }

    // --- overloads ---

    #[test]
    fn overloads_get_parameter_types_and_only_when_they_collide() {
        let src = "class C {\n    void once() {}\n\n    void add(String s) {}\n\n    void add(int a, long b) {}\n\n    void add() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.once",
                "method:C.add(String)",
                "method:C.add(int,long)",
                "method:C.add()"
            ]
        );
        assert_eq!(find(&d, "method:C.add(String)").name, "C.add");
    }

    #[test]
    fn overloaded_constructors_are_disambiguated() {
        let src = "class C {\n    C() {}\n\n    C(int x) {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:C", "method:C.C()", "method:C.C(int)"]);
    }

    #[test]
    fn overload_types_drop_annotations_final_and_whitespace() {
        let src = "class C {\n    void f(final @Nullable String a, Map<String, ? extends Number> m, List<@A Foo> l) {}\n\n    void f(int[] a, String b[], Outer.Inner c) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.f(String,Map<String,?extendsNumber>,List<Foo>)",
                "method:C.f(int[],String[],Outer.Inner)"
            ]
        );
    }

    #[test]
    fn varargs_and_generic_methods_in_overloads() {
        let src = "class C {\n    <T> void addCode(String format, Object... args) {}\n\n    void addCode(CodeBlock b) {}\n\n    void addCode(@A final String... rest) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:C",
                "method:C.addCode(String,Object...)",
                "method:C.addCode(CodeBlock)",
                "method:C.addCode(String...)"
            ]
        );
    }

    #[test]
    fn receiver_parameter_is_not_a_parameter() {
        let src = "class C {\n    void f(C this, int a) {}\n\n    void f() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:C", "method:C.f(int)", "method:C.f()"]);
    }

    #[test]
    fn identical_signatures_fall_back_to_dedupe_suffix() {
        let src = "class C {\n    void f(int a) {}\n\n    void f(int b) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "method:C.f(int)", "method:C.f(int)#2"]
        );
    }

    #[test]
    fn overloads_in_different_types_do_not_collide() {
        let src = "class A {\n    void f() {}\n}\n\nclass B {\n    void f() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.f", "class:B", "method:B.f"]);
    }

    // --- module-info ---

    #[test]
    fn module_info_declaration_is_one_module_unit() {
        let src = "// header\nimport a.B;\n\n@Deprecated\nopen module com.example.app {\n    requires java.base;\n    exports com.example.api;\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["header", "module:com.example.app"]);
        let m = find(&d, "module:com.example.app");
        assert_eq!(
            (m.kind, m.name.as_str()),
            (DeclKind::Module, "com.example.app")
        );
        assert_eq!((m.start_line, m.end_line), (4, 8));
    }

    // --- syntax errors ---

    #[test]
    fn syntax_errors_are_a_parse_error() {
        for src in [
            "class A {\n    void f( {\n}\n",
            "class A {\n    int x = ;\n}\n",
            "class A {\n",
            "class {}\n",
        ] {
            assert!(
                JavaLanguage.decls(src.as_bytes()).is_err(),
                "should be a parse error: {src:?}"
            );
            assert_eq!(outline("A.java", src.as_bytes()), Outline::ParseError);
        }
    }

    #[test]
    fn invalid_utf8_and_nul_are_parse_errors() {
        assert!(JavaLanguage.decls(b"class A {}\n\xff").is_err());
        assert!(JavaLanguage.decls(b"class A {}\0\n").is_err());
    }

    // --- names, hashes and dispatch ---

    #[test]
    fn name_spans_point_at_the_name() {
        let src = "class Box {\n    void draw() {}\n}\ninterface I {}\n";
        let d = check(src);
        let span = |key| find(&d, key).name_span.unwrap();
        assert_eq!(
            span("class:Box"),
            NameSpan {
                line: 1,
                start_char: 6,
                end_char: 9
            }
        );
        assert_eq!(
            span("method:Box.draw"),
            NameSpan {
                line: 2,
                start_char: 9,
                end_char: 13
            }
        );
        assert_eq!(
            span("interface:I"),
            NameSpan {
                line: 4,
                start_char: 10,
                end_char: 11
            }
        );
    }

    #[test]
    fn editing_one_member_leaves_the_others_hashes_alone() {
        let a = check("class S {\n    void f() {}\n\n    void g() {}\n}\n");
        let b = check("class S {\n    void f() {}\n\n    void g() { x(); }\n}\n");
        assert_eq!(find(&a, "class:S").hash, find(&b, "class:S").hash);
        assert_eq!(find(&a, "method:S.f").hash, find(&b, "method:S.f").hash);
        assert_ne!(find(&a, "method:S.g").hash, find(&b, "method:S.g").hash);
    }

    #[test]
    fn crlf_line_endings_partition_cleanly() {
        let src = "class A {\r\n    void f() {}\r\n\r\n    void g() {}\r\n}\r\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.f", "method:A.g"]);
    }

    // --- review fixes ---

    #[test]
    fn enum_semicolon_and_comments_before_it_join_the_head() {
        let src = "enum E {\n    A,\n    B\n    // sep\n    ;\n\n    void f() {}\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:E", "method:E.f"]);
        assert_eq!(range(&d, "class:E"), (1, 6), "the `;` line is in the head");
        assert_eq!(range(&d, "method:E.f"), (7, 8));
    }

    #[test]
    fn enum_semicolon_on_the_last_constant_line() {
        let src = "enum E {\n    A, B;\n\n    void f() {}\n}\n";
        let d = check(src);
        assert_eq!(range(&d, "class:E"), (1, 3));
    }

    #[test]
    fn compact_constructor_uses_the_record_components() {
        let src = "record R(int x, java.util.List<String> l) {\n    R {}\n\n    R() { this(0, null); }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:R",
                "method:R.R(int,java.util.List<String>)",
                "method:R.R()"
            ]
        );
    }

    #[test]
    fn compact_constructor_alone_keeps_the_bare_key() {
        let d = check("record R(int x) {\n    R {}\n}\n");
        assert_eq!(keys(&d), ["class:R", "method:R.R"]);
    }

    #[test]
    fn c_style_array_dimensions_drop_annotations_and_comments() {
        let src = "class C {\n    void f(String a @A [] /* c */ []) {}\n\n    void f() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:C", "method:C.f(String[][])", "method:C.f()"]
        );
    }

    #[test]
    fn module_name_drops_comments_and_whitespace() {
        let d = check("module com.\n example /* c */ .app {}\n");
        assert_eq!(keys(&d), ["module:com.example.app"]);
        assert_eq!(d[0].name, "com.example.app");
    }

    #[test]
    fn top_level_methods_are_funcs_with_their_own_overload_scope() {
        let src = "void main() {}\n\nint counter = 0;\n\nvoid run(int a) {}\n\nvoid run(String s) {}\n\nclass A {\n    void run() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "func:main",
                "func:run(int)",
                "func:run(String)",
                "class:A",
                "method:A.run"
            ]
        );
        let m = find(&d, "func:main");
        assert_eq!((m.kind, m.name.as_str()), (DeclKind::Func, "main"));
        assert_eq!(range(&d, "func:main"), (1, 2));
        assert_eq!(
            range(&d, "func:run(int)"),
            (3, 6),
            "the top-level field rides with the next unit"
        );
    }

    #[test]
    fn method_type_parameters_are_replaced_by_their_erasure() {
        let src = "class V {\n    <T extends Collection<?>> T notEmpty(T c) {}\n\n    <T extends Map<?, ?>> T notEmpty(T m) {}\n\n    <K, V> void of(K k, V v) {}\n\n    <T extends Number> void f(List<T> l) {}\n\n    <T extends Number> void g(T[] a, T... b) {}\n\n    <T extends Comparable<? super K>, K> void h(T a, K b) {}\n\n    <A, B extends A> void i(B b) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:V",
                "method:V.notEmpty(Collection)",
                "method:V.notEmpty(Map)",
                "method:V.of",
                "method:V.f",
                "method:V.g",
                "method:V.h",
                "method:V.i"
            ]
        );
    }

    #[test]
    fn erasure_shows_in_overload_keys() {
        let src = "class V {\n    <K, V> void of(K k, V v) {}\n\n    void of() {}\n\n    <T extends Number> void f(List<T> l) {}\n\n    void f() {}\n\n    <T extends Number> void g(T[] a, T... b) {}\n\n    void g() {}\n\n    <T extends Comparable<? super K>, K> void h(T a, K b) {}\n\n    void h() {}\n\n    <A, B extends A> void i(B b) {}\n\n    void i() {}\n}\n";
        let d = check(src);
        let ks = keys(&d);
        for want in [
            "method:V.of(Object,Object)",
            "method:V.f(List<Number>)",
            "method:V.g(Number[],Number...)",
            "method:V.h(Comparable,Object)",
            "method:V.i(Object)",
        ] {
            assert!(ks.contains(&want), "missing {want} in {ks:?}");
        }
    }

    #[test]
    fn constructor_type_parameters_are_erased_but_class_ones_are_not() {
        let src = "class Box<T> {\n    <U extends Number> Box(U u) {}\n\n    Box(T t) {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:Box", "method:Box.Box(Number)", "method:Box.Box(T)"]
        );
    }

    #[test]
    fn interface_keeps_a_nested_class_inside_its_one_unit() {
        let src =
            "interface I {\n    class Impl {\n        void f() {}\n    }\n\n    void g();\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["interface:I"]);
    }

    #[test]
    fn record_splits_nested_classes() {
        let src = "record R(int x) {\n    static class In {\n        void g() {}\n    }\n\n    void f() {}\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            ["class:R", "class:R.In", "method:R.In.g", "method:R.f"]
        );
    }

    #[test]
    fn allman_style_head_ends_at_the_brace_line() {
        let src = "public class A\n{\n    void f()\n    {\n    }\n}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "method:A.f"]);
        assert_eq!(range(&d, "class:A"), (1, 2));
        assert_eq!(range(&d, "method:A.f"), (3, 6));
    }

    #[test]
    fn comment_only_file_is_a_single_header() {
        let d = check("// nothing here\n/* at all */\n");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].start_line, 1);
        assert_eq!(d[0].end_line, 2);
    }

    #[test]
    fn empty_types_are_one_unit_each() {
        let src = "class A {}\nenum B {}\nrecord R() {}\n@interface N {}\n";
        let d = check(src);
        assert_eq!(keys(&d), ["class:A", "class:B", "class:R", "interface:N"]);
    }

    #[test]
    fn record_type_parameters_stay_as_written_in_the_compact_constructor() {
        let src = "record Box<T>(T t, java.util.List<T> l) {\n    Box {}\n\n    Box() { this(null, null); }\n}\n";
        let d = check(src);
        assert_eq!(
            keys(&d),
            [
                "class:Box",
                "method:Box.Box(T,java.util.List<T>)",
                "method:Box.Box()"
            ]
        );
    }

    #[test]
    fn erasure_edge_cases() {
        let src = "class C {\n    <T extends Object & Comparable<? super T>> void f(T a) {}\n\n    void f() {}\n\n    <E> void g(Outer.E a, E b) {}\n\n    void g() {}\n\n    <X extends java.util.List<String>> void h(X x) {}\n\n    void h() {}\n}\n";
        let d = check(src);
        let ks = keys(&d);
        for want in [
            "method:C.f(Object)",
            "method:C.g(Outer.E,Object)",
            "method:C.h(java.util.List)",
        ] {
            assert!(ks.contains(&want), "missing {want} in {ks:?}");
        }
    }

    // --- deep trees ---

    /// Runs `outline` on a thread with a 2 MB stack (tokio's blocking
    /// threads have 2 MiB): a walk that recurses once per tree level dies
    /// there on a tree tens of thousands of levels deep.
    fn outline_on_small_stack(src: String) -> Outline {
        std::thread::Builder::new()
            .stack_size(2 << 20)
            .spawn(move || outline("Deep.java", src.as_bytes()))
            .unwrap()
            .join()
            .expect("outline must not overflow the stack or panic")
    }

    #[test]
    fn deep_declaration_nesting_is_a_parse_error_without_overflow() {
        let n = 50_000;
        for src in [
            format!("{}{}", "class A { ".repeat(n), "}".repeat(n)),
            format!("{}{}", "enum A { X; ".repeat(n), "}".repeat(n)),
            format!("{}{}", "record A() { ".repeat(n), "}".repeat(n)),
        ] {
            assert_eq!(outline_on_small_stack(src), Outline::ParseError);
        }
    }

    #[test]
    fn deep_types_do_not_overflow_the_stack() {
        let n = 50_000;
        let deep = format!("{}B{}", "A<".repeat(n), ">".repeat(n));
        let qualified = format!("{}B", "a.".repeat(n));
        for src in [
            format!("class C {{ void f({deep} x) {{}} }}"),
            format!("void f({deep} x) {{}}"),
            format!("class C {{ <T extends {deep}> void f(T x) {{}} }}"),
            format!("record R({deep} x) {{ R {{}} }}"),
            format!("class C {{ void f({qualified} x) {{}} }}"),
        ] {
            let head: String = src.chars().take(60).collect();
            match outline_on_small_stack(src) {
                Outline::Decls(_) => {}
                other => panic!("expected Decls for {head:?}, got {other:?}"),
            }
        }
    }

    #[test]
    fn deep_types_keep_their_text_and_erasure() {
        let n = 300;
        // A type variable inside the type arguments is erased; one that is
        // part of a qualified name is not.
        let generic = format!("{}T{}", "A<".repeat(n), ">".repeat(n));
        let generic_key = format!("{}Object{}", "A<".repeat(n), ">".repeat(n));
        let qualified = format!("{}B", "T.".repeat(n));
        for (param, expected) in [(generic, generic_key), (qualified.clone(), qualified)] {
            let src =
                format!("class C {{\n    <T> void f({param} x) {{}}\n\n    void f() {{}}\n}}\n");
            let d = decls(&src);
            let key = format!("method:C.f({expected})");
            assert!(
                d.iter().any(|x| x.key == key),
                "no decl with key {key:?} in {:?}",
                d.iter().map(|x| &x.key).collect::<Vec<_>>()
            );
        }
    }

    #[test]
    fn deep_interface_nesting_is_not_limited() {
        let n = 50_000;
        let src = format!("{}{}", "interface A { ".repeat(n), "}".repeat(n));
        assert!(matches!(outline_on_small_stack(src), Outline::Decls(_)));
    }

    #[test]
    fn nesting_limit_boundary() {
        // The top-level list is level 0; a list at level 100 is an error.
        let nest = |head: &str, k: usize| format!("{}{}", head.repeat(k), "}".repeat(k));
        for head in ["class A { ", "enum A { X; ", "record A() { "] {
            assert!(
                matches!(
                    outline("A.java", nest(head, 99).as_bytes()),
                    Outline::Decls(_)
                ),
                "99 levels of {head:?}"
            );
            assert_eq!(
                outline("A.java", nest(head, 100).as_bytes()),
                Outline::ParseError,
                "100 levels of {head:?}"
            );
        }
    }

    /// The text of every call site on `lines` (all lines if empty) as
    /// `line:name`, read back through the reported columns.
    fn call_names(src: &str, lines: &[u32]) -> Vec<String> {
        let set: std::collections::BTreeSet<u32> = if lines.is_empty() {
            (1..=src.split('\n').count() as u32).collect()
        } else {
            lines.iter().copied().collect()
        };
        crate::call_sites("a.java", src.as_bytes(), &set)
            .into_iter()
            .map(|c| {
                let line = src.split('\n').nth(c.line as usize - 1).unwrap();
                let name: String = line.chars().skip(c.start).take(c.end - c.start).collect();
                format!("{}:{name}", c.line)
            })
            .collect()
    }

    #[test]
    fn calls_picks_methods_and_constructors() {
        let src = "class A {\n  void f() {\n    g();\n    a.b.h(1);\n    Outer.super.s();\n    Collections.<T>emptyList();\n    record();\n    o.new Inner();\n    new <T>Foo();\n    new a.b.Bar();\n    new Baz<>();\n    new a.Qux<T>();\n    new Anon() { };\n    new Plain();\n  }\n}";
        assert_eq!(
            call_names(src, &[]),
            [
                "3:g",
                "4:h",
                "5:s",
                "6:emptyList",
                "7:record",
                "8:Inner",
                "9:Foo",
                "10:Bar",
                "11:Baz",
                "12:Qux",
                "13:Anon",
                "14:Plain",
            ]
        );
    }

    #[test]
    fn calls_skips_what_is_not_named() {
        let src = "class A {\n  A() {\n    this(1);\n  }\n  A(int x) {\n    super(x);\n    var r = A::g;\n    var a = new int[3];\n    var b = new String[] { \"x\" };\n  }\n  @Deprecated(since = \"1\") int k;\n  enum E { X(1), Y }\n}";
        assert_eq!(call_names(src, &[]), Vec::<String>::new());
    }

    #[test]
    fn calls_narrow_to_lines() {
        let src = "class A {\n  void f() {\n    a();\n    b();\n    c();\n  }\n}";
        assert_eq!(call_names(src, &[4]), ["4:b"]);
        assert_eq!(call_names(src, &[3, 5]), ["3:a", "5:c"]);
        assert!(call_names(src, &[1]).is_empty());
    }

    #[test]
    fn calls_outside_an_error_are_still_found() {
        let src = "class A {\n  void f() {\n    ok();\n    int = = ;\n  }\n  void g() {\n    fine();\n  }\n}";
        let got = call_names(src, &[]);
        assert!(got.contains(&"3:ok".to_string()), "{got:?}");
        assert!(got.contains(&"7:fine".to_string()), "{got:?}");
    }

    #[test]
    fn calls_columns_count_unicode_scalars() {
        let src = "class A {\n  void f() {\n    String 名前 = \"日本語\"; g(); 😀(); h();\n  }\n}";
        assert_eq!(call_names(src, &[]), ["3:g", "3:h"]);
    }

    #[test]
    fn calls_skip_strings_and_comments_and_read_lambdas() {
        let src = "class A {\n  void f() {\n    String s = \"x()\"; // y()\n    /* z() */\n    run(() -> inner());\n  }\n}";
        assert_eq!(call_names(src, &[]), ["5:run", "5:inner"]);
    }

    #[test]
    fn calls_in_a_chain_belong_to_the_identifier_line() {
        let src = "class A {\n  void f() {\n    list\n      .stream()\n      .map(x)\n      .collect(y);\n  }\n}";
        assert_eq!(call_names(src, &[]), ["4:stream", "5:map", "6:collect"]);
        assert_eq!(call_names(src, &[5]), ["5:map"]);
    }

    #[test]
    fn calls_more_shapes() {
        let src = "class A {\n  enum E { X { void m() { g(); } } }\n  void f(int k) {\n    this.<T>a();\n    super.b();\n    this.c();\n    new Foo<T>.Bar();\n    new a.@Ann Foo();\n    new @Ann Foo();\n    new @Ann Gen<String>();\n    int v = switch (k) { default -> { yield h(); } };\n  }\n}";
        assert_eq!(
            call_names(src, &[]),
            [
                "2:g", "4:a", "5:b", "6:c", "7:Bar", "8:Foo", "9:Foo", "10:Gen", "11:h"
            ]
        );
    }

    #[test]
    fn calls_not_picked_more_shapes() {
        let src = "class A {\n  A(B outer) {\n    outer.super(1);\n  }\n  void f() {\n    var a = Foo::new;\n    var b = super::f;\n  }\n}";
        assert_eq!(call_names(src, &[]), Vec::<String>::new());
    }
}
