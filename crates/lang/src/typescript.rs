//! TypeScript / TSX / JavaScript declaration extraction via
//! `tree-sitter-typescript` and `tree-sitter-javascript`.
//!
//! Three grammars, chosen by extension (case-sensitive, like Go — see
//! [`crate::language_for`]): `.ts`/`.mts`/`.cts` (including `.d.ts`, which
//! is just `.ts` with no special-casing needed) use `LANGUAGE_TYPESCRIPT`
//! ([`TypeScriptLanguage`]); `.tsx` uses `LANGUAGE_TSX` ([`TsxLanguage`]),
//! which adds JSX on top of the same grammar; `.js`/`.jsx`/`.mjs`/`.cjs`
//! use `tree-sitter-javascript`'s `LANGUAGE` ([`JavaScriptLanguage`], JSX
//! included). All three share every rule below: the TypeScript grammar is
//! derived from the JavaScript one, so the node names agree and the
//! TypeScript-only kinds just never occur in a JavaScript tree. The two
//! CommonJS rules (a `require` declaration ahead of the first unit is
//! header-ish; `exports.x = …` / `module.exports = …` is an `assign:` unit)
//! apply to all three too, to keep a single rule set.
//!
//! ## Unit boundaries
//!
//! Only *top-level* nodes of `program` start units (comments and, inside a
//! class body, decorators/fields between methods never do — they simply
//! aren't unit-triggering node kinds, so the shared blank-run/next-unit
//! machinery in [`partition`] naturally carries their lines into whatever
//! unit follows, exactly as a leading doc comment does for Go).
//!
//! The header spans line 1 through the last "header-ish" top-level node
//! (an `import_statement`; a source-less/re-export `export_statement`,
//! i.e. one with neither a `declaration` nor a `value` field; or an
//! `expression_statement` whose expression is a bare `string`, e.g. a
//! `'use client'` directive; a non-exported `const`/`let`/`var` whose every
//! declarator is `require('…')` or a member access on one; or an
//! `expression_statement` that is `require('…');` or a call on a member
//! access of `require('…')`, e.g. `require('dotenv').config();`) that
//! precedes the file's first unit. A header-ish node *after* the first unit
//! is not itself a unit — it rides along into whichever unit follows, same
//! as any other non-unit content — except a `require` declaration or
//! statement, which there keeps its ordinary `const`/`var`/`stmt` unit.
//! If nothing header-ish precedes the first unit, [`partition::HeaderSpec`]
//! gets `syntactic_end: None` (so a leading comment still belongs to the
//! first unit, per [`partition::build_decls`]'s own rule).
//!
//! A header-ish node can share its own line with the first unit (`import a
//! from 'a'; function f() {}`): [`decls_for`] clamps the header's end down
//! to just before the unit's start line rather than let it swallow that
//! line — `partition::build_decls` would otherwise see an inverted range
//! and hard-fail the whole file over one packed line. The shared line then
//! belongs entirely to the unit, same as any other content sharing a
//! unit's own line (see "Same-line join" below).
//!
//! `export`, `export default`, and `declare` (`ambient_declaration`) are
//! transparent to kind/name/key: unwrapping an `export_statement` follows
//! its `declaration` field (or `value`, for `export default <anonymous
//! expression>`, which has no `declaration`), and unwrapping an
//! `ambient_declaration` follows its one child — via [`classify_ambient`],
//! called both directly (`declare function f() {}`) and through
//! `export_statement.declaration` (`export declare function f() {}`; the
//! grammar puts `declare` *inside* the export, not the other way around).
//! `declare global { ... }` is the one case with no identifier node at all
//! (the grammar treats `global` as a bare unnamed keyword token, not a
//! field) — it becomes a `Namespace` named `global`, with `name_span`
//! pointing at that keyword token itself. `declare module 'foo'`'s `name`
//! likewise has no separate identifier node — the quoted string itself,
//! per the grammar, *is* the name field — so `name_span` points at the
//! string's own `string_fragment` child (excluding the quotes), or, for
//! the content-free `declare module ''`, the `string` node itself (no
//! `string_fragment` child exists to point at). `export import A = B.C;`
//! (an `export_statement` wrapping an `import_alias`) is header-ish, same
//! as a plain `import_statement` — a bare (non-exported) `import_alias`
//! isn't unit-triggering at all (it falls through as ordinary non-unit
//! content, same as any other statement not in the table below).
//!
//! `export default <identifier>`/`export default <member expression>`
//! (optionally wrapped in `(...)`, `as T`, or `satisfies T`) is not a unit:
//! it names an *existing* declaration rather than introducing new content,
//! so there's nothing for a `Decl` here to represent — the identifier's
//! own declaration is what actually owns those lines. `export default
//! connect(mapState)(App);` is a *call result*, not a bare name, so it
//! still becomes a `default` unit (via the generic `Const` case). A
//! class-expression `export default class { ... }`'s methods are keyed off
//! the head's own name (`default`), i.e. `default.m` / `method:default.m`
//! — the natural extension of the named-class rule to the one case with no
//! name of its own. (`export default abstract class { ... }` — an
//! anonymous *abstract* class expression — has no grammar production at
//! all in `tree-sitter-typescript`; it's accepted as a `ParseError`, same
//! as any other syntax the grammar itself rejects.)
//!
//! A class splits into a head unit (`Class`) plus one unit per method
//! ([`DeclKind::Method`]): `method_definition` (plain methods, the
//! constructor, static methods, get/set accessors), `abstract_method_signature`,
//! and `method_signature` (a bodyless method — a `declare class`'s only
//! shape for one, and also how a regular class spells an overload
//! signature ahead of its implementing `method_definition`). Any other
//! class member (a field, an `index_signature`, a `class_static_block`, a
//! decorator, a comment) is not itself unit-triggering: it rides along
//! with whatever unit follows, same as a top-level comment. The head's own
//! end is the last such non-method member before the first method, or the
//! class body's opening `{` if there is none; the *last* method's end is
//! always the class node's own end line, so the closing `}` belongs to it
//! (see [`build_class_units`]). Consecutive methods sharing a key — an
//! overload group, whether bodyless signatures alone (`declare class`) or
//! signatures plus an implementation — merge into one unit, the same way
//! top-level function overloads do (see [`merge_method_overloads`]); a
//! getter and setter of the same property never collide this way, since
//! [`classify_method`] bakes the accessor kind into the key.
//!
//! A top-level `describe(...)` call (including a `.only`/`.skip`/`.todo`/
//! `.concurrent` modifier) whose first argument is a string literal and
//! whose second argument is an arrow function or function expression with a
//! block body splits into a head unit (`Stmt`) plus one unit per *child*
//! directly in the callback body — an `expression_statement` whose callee,
//! after [`strip_test_modifiers`], is exactly `it`, `test`, `describe`,
//! `beforeAll`, `beforeEach`, `afterEach`, or `afterAll` (see
//! [`build_describe_units`] and [`classify_describe_child`]). A lifecycle
//! hook is a child *wherever it appears* — first, in the middle, or last —
//! exactly like a test: editing only a `beforeEach` shouldn't make the test
//! next to it look modified, and there's no reason to treat a hook
//! differently depending on its position. This is the same head-plus-members
//! *shape* as a class's split (a separate function, not a reuse of
//! [`build_class_units`] itself): everything before the first child (a
//! shared `const`, a helper function, ...) rides along into the head (same
//! as a class's fields before its first method) — except a comment
//! immediately before the first child, which rides along into that child
//! instead, same as a doc comment on a method — a non-test, non-hook
//! statement between two children rides along into whichever follows (same
//! as a field between two methods), and the *last* child owns the whole
//! statement's own end line, so the closing `});` belongs to it — a
//! trailing `afterAll` included, since it's a child too. Nesting only ever
//! goes one level deep — a child `describe` becomes one unit covering its
//! entire body, never split further: the outline tree shows children flat
//! with no indentation, so splitting a nested `describe` any further would
//! make it unreadable which outer `describe` a given test belongs to.
//! `describe.each(table)(...)` is never split — its callee drills down
//! through the chained call to its own innermost callee, `describe.each`
//! (`.each` isn't a stripped modifier), so it never reads as plain
//! `describe` in the first place; the same reasoning is why
//! `it.each(...)(...)` never counts as a child either. A `describe` with no
//! test or hook children stays a single unit, exactly as before this split
//! existed — but one whose body is *only* hooks (no `it`/`test`/`describe`)
//! still splits into head plus one unit per hook, same as any other set of
//! children.
//!
//! Consecutive `function_signature` overloads sharing a name, plus the
//! implementing `function_declaration`/`generator_function_declaration`
//! (or, in a `.d.ts`, just more signatures — `declare function` included),
//! merge into a single `Func` unit: see [`merge_func_overloads`]. A unit
//! that would start on the same source line as the previous unit's own
//! syntactic end (`const a = 1; const b = 2;`, or a class packed onto one
//! line) is folded into that previous unit instead of creating a
//! zero-width or overlapping one — `partition::build_decls` requires this
//! to be done by the caller (see [`merge_same_line`]).
//!
//! A top-level statement that is neither header-ish nor one of the table's
//! unit-triggering shapes (an `if`/`for`/`try`/... statement, a bare
//! `import_alias`, a bare non-call expression statement, an assignment
//! whose left side is not a member chain — `x = 1`, `a[b] = 1`, `this.x =
//! 1`, `a?.b = 1` — ...) rides along
//! into whichever unit follows, same as a comment — it is deliberately
//! *not* a [`ParseError`], so one stray top-level side-effecting statement
//! doesn't degrade a whole file's outline.
//!
//! A `const`/`let`/`var` declarator's value is looked at through
//! [`unwrap_value_wrapper`] — `(expr)`, `expr as T`, `expr satisfies T` —
//! before deciding `Func` vs. `Const`/`Var`: none of these change what a
//! value *is*, so `const f = (() => {}) as Handler;` is still `Func`. A
//! *call* (`const f = useCallback(() => {});`) is not unwrapped this way —
//! it's a real call producing a new value, not a wrapper around an
//! existing one — so it stays `Const`, per the table.
//!
//! A destructuring declarator's name (`const { a, b } = x`/`const [a] = x`)
//! is the first identifier found by a preorder walk
//! ([`first_identifier_in`]) that skips a `pair_pattern`'s key side
//! entirely: `const { a: renamed } = x` resolves to `renamed`, and
//! `const { [k]: v } = x` resolves to `v` — a computed key's own expression
//! (`k`) is never itself a binding, so its subtree isn't walked into either.
//!
//! A top-level `Stmt` call's key must stay stable under reformatting and
//! under a test framework's `.only`/`.skip`/`.todo`/`.concurrent` modifier
//! being added or removed: [`classify_call_stmt`] strips all whitespace
//! from the callee text (so a multi-line callee keys the same as a
//! one-line one) and strips a trailing modifier segment from the *key*
//! only (`describe.only('x', ...)` keeps `stmt:describe:x`; `name` keeps
//! the modifier: `describe.only 'x'`). A callee that isn't an identifier or
//! a chain of member accesses bottoming out in one — a parenthesized,
//! arrow, or function expression called immediately (`(() => {})()`) — has
//! no name of its own to key on, so it becomes one fixed unit,
//! `stmt:iife`/`iife`, rather than something derived from its (arbitrary,
//! often multi-line) body text. `await main();` is a `Stmt` on `main`,
//! same as `main();` — `await` is unwrapped before classification, since
//! it doesn't change what's being called; `void main();` is deliberately
//! *not* unwrapped the same way — `void` changes what the statement is
//! *for* (discarding a value) in a way `await` doesn't — so it's left as
//! ordinary non-unit content.
//!
//! A split `describe`'s head keeps exactly the key it had before the split
//! existed (`stmt:describe:x`), so a Viewed mark made against the unsplit
//! `describe` still *matches* by key across the commit that introduces the
//! split — but the head's own range shrinks to just its own lines, so its
//! hash changes too, and the next push-follow reconciliation (docs/design.md
//! §6) finds the mismatch and clears that Viewed mark
//! (`changed_since_viewed=true`) same as any other edit would. Each child is
//! a key nobody has seen before, so it starts unviewed — the same nature as
//! a class/impl splitting into head-plus-members for the first time (Rust
//! #39). Each child's key extends the head's with its own callee and, if
//! its first argument is a string literal, that literal's content
//! (`stmt:describe:x/it:y`, `stmt:describe:x/describe:z`) — a Jest/Vitest
//! hook has no string first argument, so its key is just the callee
//! (`stmt:describe:x/beforeEach`; a Mocha-style `beforeEach('desc', fn)`
//! gets `beforeEach:desc`, same as `it`); two of the same hook in one `describe`
//! dedupe the usual way (`stmt:describe:x/beforeEach#2`). A modifier is
//! stripped from a child's key segment the same way it is from the head's,
//! while still showing in the child's own `name`.
use std::cell::RefCell;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, SameLineUnit, UnitSpec, clamp_header_end, end_line, field, find_child_kind,
    maybe_span, merge_same_line, start_line, strip_whitespace, text,
};
use crate::{Decl, DeclKind, NameSpan, ParseError};

thread_local! {
    /// `tree_sitter::Parser` is not `Send`, so each thread gets its own of
    /// each grammar, built once and reused rather than reconstructed per
    /// call (see [`go::PARSER`](crate::go)).
    static TS_PARSER: RefCell<Parser> = RefCell::new(new_parser(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()));
    static TSX_PARSER: RefCell<Parser> = RefCell::new(new_parser(tree_sitter_typescript::LANGUAGE_TSX.into()));
    static JS_PARSER: RefCell<Parser> = RefCell::new(new_parser(tree_sitter_javascript::LANGUAGE.into()));
}

fn new_parser(language: tree_sitter::Language) -> Parser {
    let mut parser = Parser::new();
    parser
        .set_language(&language)
        .expect("tree-sitter grammar failed to load");
    parser
}

#[derive(Clone, Copy)]
enum Grammar {
    Ts,
    Tsx,
    Js,
}

/// Rules for [`type_span`](crate::type_span): the class declarations
/// (decorators sit on the `class_declaration` itself, or on the wrapping
/// `export_statement`, which is not part of the range). Interfaces, enums and
/// type aliases are single units already, so they are not listed; a class
/// expression's name is the variable's, not the class node's, so it is not
/// listed either.
const TYPES: crate::type_decl::TypeTable = crate::type_decl::TypeTable {
    kinds: &["class_declaration", "abstract_class_declaration"],
    name: crate::type_decl::name_field,
    tolerate_errors: None,
    end_line: crate::partition::end_line,
};

fn type_span_for(src: &[u8], line: u32, character: usize, grammar: Grammar) -> Option<(u32, u32)> {
    crate::type_decl::find_with(
        &TYPES,
        src,
        line,
        character,
        || parse(src, grammar),
        |_| true,
    )
}

fn parse(src: &[u8], grammar: Grammar) -> Option<tree_sitter::Tree> {
    match grammar {
        Grammar::Ts => TS_PARSER.with(|p| p.borrow_mut().parse(src, None)),
        Grammar::Tsx => TSX_PARSER.with(|p| p.borrow_mut().parse(src, None)),
        Grammar::Js => JS_PARSER.with(|p| p.borrow_mut().parse(src, None)),
    }
}

/// The identifier naming what a TypeScript / JavaScript `call_expression` or
/// `new_expression` calls (docs/design.md §72): `f` of `f()` (also
/// `f<T>()` and the tagged template ``f`x` ``), `b` of `a.b()` / `a?.b()` /
/// `this.#b()`, `Foo` of `new Foo()` and `new a.Foo()`. `super()`, `import()`
/// and callees of any other shape (`f()()`, `a[0]()`, `(f)()`) are not named.
fn ts_call_name(node: Node) -> Option<Node> {
    let callee = match node.kind() {
        "call_expression" => node.child_by_field_name("function")?,
        "new_expression" => node.child_by_field_name("constructor")?,
        _ => return None,
    };
    match callee.kind() {
        "identifier" => Some(callee),
        "member_expression" => callee.child_by_field_name("property").filter(|p| {
            matches!(
                p.kind(),
                "property_identifier" | "private_property_identifier"
            )
        }),
        _ => None,
    }
}

/// [`crate::Language`] implementation for `.ts`/`.mts`/`.cts` (including
/// `.d.ts`), backed by `tree-sitter-typescript`'s `LANGUAGE_TYPESCRIPT`
/// grammar.
pub struct TypeScriptLanguage;

impl crate::Language for TypeScriptLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_for(src, Grammar::Ts)
    }

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        crate::call_sites::collect(src, lines, || parse(src, Grammar::Ts), ts_call_name)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        type_span_for(src, line, character, Grammar::Ts)
    }
}

/// [`crate::Language`] implementation for `.tsx`, backed by
/// `tree-sitter-typescript`'s `LANGUAGE_TSX` grammar (TypeScript plus JSX).
pub struct TsxLanguage;

impl crate::Language for TsxLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_typescript::LANGUAGE_TSX.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_for(src, Grammar::Tsx)
    }

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        crate::call_sites::collect(src, lines, || parse(src, Grammar::Tsx), ts_call_name)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        type_span_for(src, line, character, Grammar::Tsx)
    }
}

/// [`crate::Language`] implementation for `.js`/`.jsx`/`.mjs`/`.cjs`,
/// backed by `tree-sitter-javascript`'s `LANGUAGE` grammar (JSX included).
/// The rules are this module's, shared with TypeScript: the TypeScript
/// grammar is derived from the JavaScript one and names its nodes the same
/// way, so the TypeScript-only node kinds simply never appear here
/// (docs/design.md §4 "JavaScript").
pub struct JavaScriptLanguage;

impl crate::Language for JavaScriptLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_javascript::LANGUAGE.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_for(src, Grammar::Js)
    }

    fn reads_calls(&self) -> bool {
        true
    }

    fn call_sites(
        &self,
        src: &[u8],
        lines: &std::collections::BTreeSet<u32>,
    ) -> Vec<crate::CallSite> {
        crate::call_sites::collect(src, lines, || parse(src, Grammar::Js), ts_call_name)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        type_span_for(src, line, character, Grammar::Js)
    }
}

fn decls_for(src: &[u8], grammar: Grammar) -> Result<Vec<Decl>, ParseError> {
    partition::validate_text(src)?;

    let tree = parse(src, grammar).ok_or(ParseError)?;
    let root = tree.root_node();
    if root.has_error() {
        return Err(ParseError);
    }

    let items = classify_top_level_items(root, src)?;

    // A `require` declaration is header-ish only ahead of the first real
    // unit; after it, it is a unit like any other `const` / `var`. The
    // first real unit is therefore the first `Unit` (never a `Require`).
    let first_unit_idx = items
        .iter()
        .position(|it| matches!(it, TopLevelItem::Unit(_)));
    let header_end_candidate = first_unit_idx.and_then(|fi| {
        items[..fi].iter().rev().find_map(|it| match it {
            TopLevelItem::HeaderIsh(node) | TopLevelItem::Require(node, _) => Some(end_line(*node)),
            _ => None,
        })
    });

    let mut raw_units = Vec::new();
    for (idx, item) in items.into_iter().enumerate() {
        match item {
            TopLevelItem::Unit(units) => raw_units.extend(units),
            TopLevelItem::Require(_, units) if first_unit_idx.is_some_and(|fi| idx > fi) => {
                raw_units.extend(units);
            }
            _ => {}
        }
    }

    // A header-ish node can share its line with the first unit (`import a
    // from 'a'; function f() {}`); `header_end_candidate` would then be
    // `>=` the first unit's own start line, which `partition::build_decls`
    // treats as an inverted range and rejects outright. `clamp_header_end`
    // clamps it down to just before the first unit's start instead — the
    // import (and the rest of that shared line) then rides along as part
    // of the unit, same as any other non-unit content that shares a
    // unit's line.
    let header_end =
        header_end_candidate.and_then(|end| clamp_header_end(end, raw_units[0].start_line));

    let raw_units = merge_func_overloads(raw_units);
    let raw_units = merge_same_line(raw_units);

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

/// One unit as this module sees it, before the overload-merge and
/// same-line-join passes decide whether it survives as its own
/// [`UnitSpec`] or gets folded into a neighbor.
#[derive(Debug)]
struct RawUnit {
    kind: DeclKind,
    name: String,
    key: String,
    name_span: Option<NameSpan>,
    /// 1-based first line of this unit's own syntactic node — used only
    /// by [`merge_same_line`] (never by [`partition::build_decls`], which
    /// computes a unit's actual start itself).
    start_line: u32,
    syntactic_end: u32,
    /// `Some(name)` only for a `Func` candidate that can take part in
    /// overload merging: a top-level `function_declaration`,
    /// `generator_function_declaration`, or `function_signature` (with or
    /// without `declare`). A `const f = () => {}`-style `Func` is not a
    /// candidate — TypeScript overloads are a function-declaration-only
    /// feature.
    func_name: Option<String>,
}

impl RawUnit {
    fn simple(
        kind: DeclKind,
        name: String,
        key: String,
        name_span: Option<NameSpan>,
        pos: Node,
    ) -> RawUnit {
        RawUnit {
            kind,
            name,
            key,
            name_span,
            start_line: start_line(pos),
            syntactic_end: end_line(pos),
            func_name: None,
        }
    }

    fn into_unit_spec(self) -> UnitSpec {
        UnitSpec {
            kind: self.kind,
            name: self.name,
            key: self.key,
            name_span: self.name_span,
            receiver: None,
            syntactic_end: self.syntactic_end,
        }
    }
}

/// A top-level child of `program`, classified but not yet merged.
enum TopLevelItem<'a> {
    /// An `import_statement`, a source-less/re-export `export_statement`,
    /// or a string-directive `expression_statement`.
    HeaderIsh(Node<'a>),
    /// A non-exported `const` / `let` / `var` whose declarators are all
    /// `require('…')` (or a member access on one), or a bare `require('…');`
    /// / `require('…').x();` statement. Header-ish when it
    /// precedes the first [`TopLevelItem::Unit`], otherwise the carried
    /// units (its ordinary `const` / `var` / `stmt` classification) — see
    /// [`is_require_declaration`] and [`is_require_statement`].
    Require(Node<'a>, Vec<RawUnit>),
    /// A comment, `hash_bang_line`, or any other top-level node this
    /// module doesn't turn into a unit (see this module's doc for why
    /// that's a deliberate degrade-gracefully choice, not an oversight).
    Skip,
    /// One or more units contributed by this single top-level node (more
    /// than one only for a class: head plus methods).
    Unit(Vec<RawUnit>),
}

fn classify_top_level_items<'a>(
    root: Node<'a>,
    src: &[u8],
) -> Result<Vec<TopLevelItem<'a>>, ParseError> {
    let mut cursor = root.walk();
    let mut items = Vec::new();
    for node in root.named_children(&mut cursor) {
        items.push(classify_program_child(node, src)?);
    }
    Ok(items)
}

fn classify_program_child<'a>(node: Node<'a>, src: &[u8]) -> Result<TopLevelItem<'a>, ParseError> {
    match node.kind() {
        "comment" | "hash_bang_line" => Ok(TopLevelItem::Skip),
        "import_statement" => Ok(TopLevelItem::HeaderIsh(node)),
        "export_statement" => classify_export_statement(node, src),
        "expression_statement" => classify_expression_statement(node, src),
        "ambient_declaration" => units_item(classify_ambient(node, node, src)?),
        "lexical_declaration" | "variable_declaration" if is_require_declaration(node, src) => Ok(
            TopLevelItem::Require(node, vec![classify_var_like(node, node, src)?]),
        ),
        _ => units_item(classify_declaration_like(node, node, src)?),
    }
}

/// Handles an `ambient_declaration` node (`declare ...`), including
/// `declare global { ... }`, which has no identifier node at all —
/// `global` is a bare unnamed keyword token, not a field. `pos` is the
/// original top-level node used for the resulting unit(s)' line span: the
/// `ambient_declaration` itself when it's reached directly (`declare
/// function f() {}`), or the wrapping `export_statement` for `export
/// declare function f() {}` (reached via [`classify_declaration_like`]'s
/// own `"ambient_declaration"` arm, since `declare` can sit *inside* an
/// `export_statement`'s `declaration` field, not just at the top level).
fn classify_ambient(
    ambient: Node,
    pos: Node,
    src: &[u8],
) -> Result<Option<Vec<RawUnit>>, ParseError> {
    let inner = ambient.named_child(0).ok_or(ParseError)?;
    if inner.kind() == "statement_block" {
        let span = find_child_kind(ambient, "global").and_then(|kw| maybe_span(kw, src));
        return Ok(Some(vec![RawUnit::simple(
            DeclKind::Namespace,
            "global".to_string(),
            "namespace:global".to_string(),
            span,
            pos,
        )]));
    }
    classify_declaration_like(inner, pos, src)
}

fn units_item<'a>(units: Option<Vec<RawUnit>>) -> Result<TopLevelItem<'a>, ParseError> {
    Ok(match units {
        Some(units) => TopLevelItem::Unit(units),
        None => TopLevelItem::Skip,
    })
}

fn classify_export_statement<'a>(
    node: Node<'a>,
    src: &[u8],
) -> Result<TopLevelItem<'a>, ParseError> {
    if let Some(decl) = field(node, "declaration") {
        // `export import A = B.C;`: an import-equals alias is treated the
        // same as a plain `import_statement`, not as a unit — a bare
        // (non-exported) `import_alias` already isn't one either, via
        // `classify_declaration_like`'s fallback.
        if decl.kind() == "import_alias" {
            return Ok(TopLevelItem::HeaderIsh(node));
        }
        return units_item(classify_declaration_like(decl, node, src)?);
    }
    if let Some(value) = field(node, "value") {
        return units_item(classify_export_default_value(value, node, src)?);
    }
    // Neither field: a bare re-export (`export { a } from 'x'`, `export *
    // from 'x'`) or a source-less export clause (`export { a }`,
    // `export {}`).
    Ok(TopLevelItem::HeaderIsh(node))
}

fn classify_expression_statement<'a>(
    node: Node<'a>,
    src: &[u8],
) -> Result<TopLevelItem<'a>, ParseError> {
    let mut inner = node.named_child(0).ok_or(ParseError)?;
    // `await main();` is a `Stmt` on `main`, same as `main();` — `await`
    // is transparent. `void main();` is not unwrapped: `void` changes what
    // the statement is *for* (discarding a promise/return value) in a way
    // `await` doesn't, so it's left as a non-unit expression statement.
    if inner.kind() == "await_expression"
        && let Some(awaited) = inner.named_child(0)
    {
        inner = awaited;
    }
    match inner.kind() {
        "string" => Ok(TopLevelItem::HeaderIsh(node)),
        // Unexported `namespace Foo { ... }` parses as an expression
        // statement wrapping `internal_module` (the grammar treats a bare
        // namespace as ambiguous with an expression at this position).
        "internal_module" => units_item(classify_declaration_like(inner, node, src)?),
        "call_expression" if is_require_statement(inner, src) => Ok(TopLevelItem::Require(
            node,
            classify_call_stmt(inner, node, src)?,
        )),
        "call_expression" => Ok(TopLevelItem::Unit(classify_call_stmt(inner, node, src)?)),
        "assignment_expression" => classify_member_assignment(inner, node, src),
        _ => Ok(TopLevelItem::Skip),
    }
}

/// Whether `node` (a `lexical_declaration` / `variable_declaration`) has at
/// least one declarator and every declarator's value is `require('…')` or a
/// member access chain on one (`require('…').x`). One other declarator
/// (`const a = require('a'), b = 1;`) makes it an ordinary `const` / `var`.
fn is_require_declaration(node: Node, src: &[u8]) -> bool {
    let mut cursor = node.walk();
    let mut any = false;
    for declarator in node.named_children(&mut cursor) {
        if declarator.kind() != "variable_declarator" {
            continue;
        }
        let Some(value) = field(declarator, "value") else {
            return false;
        };
        if !is_require_value(value, src) {
            return false;
        }
        any = true;
    }
    any
}

/// `require('x')` — callee the identifier `require`, exactly one argument
/// that is a string literal — optionally under any number of non-computed
/// member accesses.
fn is_require_value(node: Node, src: &[u8]) -> bool {
    let mut n = node;
    while n.kind() == "member_expression" {
        match field(n, "object") {
            Some(object) => n = object,
            None => return false,
        }
    }
    if n.kind() != "call_expression" {
        return false;
    }
    let Some(function) = field(n, "function") else {
        return false;
    };
    if function.kind() != "identifier" || text(function, src).ok().as_deref() != Some("require") {
        return false;
    }
    field(n, "arguments").is_some_and(|args| {
        args.kind() == "arguments"
            && args.named_child_count() == 1
            && args.named_child(0).is_some_and(|a| a.kind() == "string")
    })
}

/// Whether the call `call` of an `expression_statement` is a bare
/// `require('x');` (a side-effect load) or a call on a member access of
/// `require('x')` (`require('dotenv').config();`). Header-ish ahead of the
/// first unit, like a `require` declaration.
fn is_require_statement(call: Node, src: &[u8]) -> bool {
    if is_require_value(call, src) {
        return true;
    }
    field(call, "function")
        .is_some_and(|f| f.kind() == "member_expression" && is_require_value(f, src))
}

/// Whether `node` is a chain of non-computed member accesses starting at an
/// identifier (`exports.x`, `module.exports.x`, `Foo.prototype.bar`).
fn is_member_chain(node: Node) -> bool {
    let mut n = node;
    let mut members = 0;
    while n.kind() == "member_expression" {
        members += 1;
        // `a?.b = 1` is a syntax error at runtime; never a unit.
        let mut cursor = n.walk();
        if n.children(&mut cursor)
            .any(|c| c.kind() == "optional_chain")
        {
            return false;
        }
        match field(n, "object") {
            Some(object) => n = object,
            None => return false,
        }
    }
    members > 0 && n.kind() == "identifier"
}

/// A top-level `a.b = value;` (CommonJS `exports.f = …`,
/// `module.exports = …`, `Foo.prototype.m = …`): a `Stmt` keyed
/// `assign:<left>`, never `stmt:` so it can't collide with a call statement
/// on the same text. An assignment whose left side is anything else
/// (a bare identifier, a computed access, `this.x`) is not a unit. A chained
/// `a.b = c.d = 1` is named by its outermost left side.
fn classify_member_assignment<'a>(
    assign: Node<'a>,
    stmt: Node<'a>,
    src: &[u8],
) -> Result<TopLevelItem<'a>, ParseError> {
    let left = field(assign, "left").ok_or(ParseError)?;
    if !is_member_chain(left) {
        return Ok(TopLevelItem::Skip);
    }
    let name = strip_whitespace(&text(left, src)?);
    Ok(TopLevelItem::Unit(vec![RawUnit::simple(
        DeclKind::Stmt,
        name.clone(),
        format!("assign:{name}"),
        maybe_span(left, src),
        stmt,
    )]))
}

/// Classifies an already-unwrapped declaration-like node (`node`), using
/// `pos` — the original top-level node, before any `export`/`declare`
/// unwrapping — for the resulting unit(s)' line span. Returns `None` for
/// anything not in this module's unit-triggering table (see this module's
/// doc): such a node is simply not a unit.
fn classify_declaration_like(
    node: Node,
    pos: Node,
    src: &[u8],
) -> Result<Option<Vec<RawUnit>>, ParseError> {
    match node.kind() {
        "function_declaration" | "generator_function_declaration" | "function_signature" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let mut unit = RawUnit::simple(
                DeclKind::Func,
                name.clone(),
                format!("func:{name}"),
                maybe_span(name_node, src),
                pos,
            );
            unit.func_name = Some(name);
            Ok(Some(vec![unit]))
        }
        "lexical_declaration" | "variable_declaration" => {
            Ok(Some(vec![classify_var_like(node, pos, src)?]))
        }
        "class_declaration" | "abstract_class_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            let key = format!("class:{name}");
            Ok(Some(build_class_units(
                node,
                pos,
                name,
                key,
                maybe_span(name_node, src),
                src,
            )?))
        }
        "interface_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            Ok(Some(vec![RawUnit::simple(
                DeclKind::Interface,
                name.clone(),
                format!("interface:{name}"),
                maybe_span(name_node, src),
                pos,
            )]))
        }
        "type_alias_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            Ok(Some(vec![RawUnit::simple(
                DeclKind::Type,
                name.clone(),
                format!("type:{name}"),
                maybe_span(name_node, src),
                pos,
            )]))
        }
        "enum_declaration" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let name = text(name_node, src)?;
            Ok(Some(vec![RawUnit::simple(
                DeclKind::Enum,
                name.clone(),
                format!("enum:{name}"),
                maybe_span(name_node, src),
                pos,
            )]))
        }
        "internal_module" | "module" => {
            let name_node = field(node, "name").ok_or(ParseError)?;
            let (name, span_node) = namespace_name(name_node, src)?;
            Ok(Some(vec![RawUnit::simple(
                DeclKind::Namespace,
                name.clone(),
                format!("namespace:{name}"),
                maybe_span(span_node, src),
                pos,
            )]))
        }
        // `export declare function f() {}`: the `declaration` field is the
        // `ambient_declaration` itself (`declare` sits inside the
        // `export_statement`, not the other way around).
        "ambient_declaration" => classify_ambient(node, pos, src),
        _ => Ok(None),
    }
}

/// `declare module 'foo'`'s name: `foo`, with `name_span` on the string's
/// own `string_fragment` child (not the whole `string` node, which would
/// include the quotes) — or, for the degenerate empty-string module name
/// `declare module ''`, no `string_fragment` child exists at all (there's
/// no content to hold one), so `name_span` falls back to the `string` node
/// itself.
fn namespace_name<'a>(name_node: Node<'a>, src: &[u8]) -> Result<(String, Node<'a>), ParseError> {
    if name_node.kind() == "string" {
        let span_node = string_fragment_of(name_node).unwrap_or(name_node);
        Ok((strip_outer_quote(&text(name_node, src)?), span_node))
    } else {
        Ok((text(name_node, src)?, name_node))
    }
}

fn string_fragment_of(string_node: Node) -> Option<Node> {
    let mut cursor = string_node.walk();
    string_node
        .named_children(&mut cursor)
        .find(|c| c.kind() == "string_fragment")
}

/// Unwraps `(expr)`, `expr as T`, and `expr satisfies T` — none of these
/// change what a value *is*, only how it's written or typed, so both the
/// `const`-vs-`Func` classifier ([`classify_var_like`]) and the anonymous
/// `export default` classifier ([`classify_export_default_value`]) look
/// through them to decide what's actually underneath. A call
/// (`useCallback(() => ...)`) is deliberately *not* unwrapped this way —
/// it's a real call producing a new value, not a wrapper around an
/// existing one, so only a declarator's value that *is itself*
/// arrow/function/generator-shaped makes it `Func`; `const f =
/// useCallback(() => ...)` stays `Const`.
fn unwrap_value_wrapper(node: Node) -> Node {
    let mut n = node;
    while matches!(
        n.kind(),
        "parenthesized_expression" | "as_expression" | "satisfies_expression"
    ) {
        match n.named_child(0) {
            Some(inner) => n = inner,
            None => break,
        }
    }
    n
}

fn classify_var_like(node: Node, pos: Node, src: &[u8]) -> Result<RawUnit, ParseError> {
    let mut cursor = node.walk();
    let first_declarator = node
        .named_children(&mut cursor)
        .find(|c| c.kind() == "variable_declarator")
        .ok_or(ParseError)?;
    let name_node = field(first_declarator, "name").ok_or(ParseError)?;
    let (name, span_node) = pattern_name(name_node, src)?;
    let value = field(first_declarator, "value").map(unwrap_value_wrapper);

    let is_func_like_value = value
        .map(|v| {
            matches!(
                v.kind(),
                "arrow_function" | "function_expression" | "generator_function"
            )
        })
        .unwrap_or(false);
    if is_func_like_value {
        return Ok(RawUnit::simple(
            DeclKind::Func,
            name.clone(),
            format!("func:{name}"),
            maybe_span(span_node, src),
            pos,
        ));
    }

    let kind = match node.kind() {
        "lexical_declaration" => {
            let kw = field(node, "kind").ok_or(ParseError)?;
            if kw.kind() == "const" {
                DeclKind::Const
            } else {
                DeclKind::Var
            }
        }
        "variable_declaration" => DeclKind::Var,
        other => unreachable!("classify_var_like called on non-var node {other:?}"),
    };
    let prefix = match kind {
        DeclKind::Const => "const",
        DeclKind::Var => "var",
        _ => unreachable!("kind is always Const or Var here"),
    };
    Ok(RawUnit::simple(
        kind,
        name.clone(),
        format!("{prefix}:{name}"),
        maybe_span(span_node, src),
        pos,
    ))
}

/// The declarator's bound name for `object_pattern`/`array_pattern`: the
/// first identifier in the pattern, found by a preorder walk
/// ([`first_identifier_in`]) that skips a `pair_pattern`'s key side
/// entirely (so `{ a: renamed }` resolves to `renamed`, not `a`, and
/// `{ [k]: v }` resolves to `v`, not `k` — a computed key's expression is
/// never itself a binding).
fn pattern_name<'a>(name_node: Node<'a>, src: &[u8]) -> Result<(String, Node<'a>), ParseError> {
    match name_node.kind() {
        "object_pattern" | "array_pattern" => {
            let ident = first_identifier_in(name_node).ok_or(ParseError)?;
            Ok((text(ident, src)?, ident))
        }
        _ => Ok((text(name_node, src)?, name_node)),
    }
}

fn first_identifier_in(node: Node) -> Option<Node> {
    match node.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => return Some(node),
        // A computed key's expression (`{ [k]: v }`'s `k`) is never itself
        // a binding — skip its subtree entirely rather than let `k` be
        // mistaken for the bound name `v`.
        "computed_property_name" => return None,
        // `{ a: renamed }` / `{ [k]: v }`: the bound name is always the
        // *value* side of the pair; the key is never a binding, whether
        // it's a plain `property_identifier` or a `computed_property_name`.
        "pair_pattern" => return field(node, "value").and_then(first_identifier_in),
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if let Some(found) = first_identifier_in(child) {
            return Some(found);
        }
    }
    None
}

/// Classifies `export default <value>`. Returns `None` — not a unit, rides
/// along like any other non-unit content — for a bare identifier or member
/// expression (`export default foo;`, `export default foo.bar;`,
/// optionally wrapped in `(...)`/`as T`/`satisfies T`): it names an
/// *existing* declaration rather than introducing new content of its own,
/// so there is nothing here for a `Decl` to represent — the identifier's
/// own declaration (elsewhere, or in another file entirely) is what
/// actually owns those lines conceptually. A *call* result
/// (`export default connect(...)(App);`) is not this case — it produces a
/// new value — so it still becomes a `default` unit (via the `Const`
/// fallback below).
fn classify_export_default_value(
    value: Node,
    pos: Node,
    src: &[u8],
) -> Result<Option<Vec<RawUnit>>, ParseError> {
    let value = unwrap_value_wrapper(value);
    let span = find_child_kind(pos, "default").and_then(|kw| maybe_span(kw, src));
    match value.kind() {
        "identifier" | "member_expression" => Ok(None),
        "arrow_function" | "function_expression" | "generator_function" => {
            Ok(Some(vec![RawUnit::simple(
                DeclKind::Func,
                "default".to_string(),
                "default".to_string(),
                span,
                pos,
            )]))
        }
        "class" | "class_declaration" | "abstract_class_declaration" => {
            Ok(Some(build_class_units(
                value,
                pos,
                "default".to_string(),
                "default".to_string(),
                span,
                src,
            )?))
        }
        _ => Ok(Some(vec![RawUnit::simple(
            DeclKind::Const,
            "default".to_string(),
            "default".to_string(),
            span,
            pos,
        )])),
    }
}

/// Splits a class into its head unit (`Class`) plus one unit per method
/// (`Method`), per this module's doc. `name`/`key` are the already-decided
/// head name/key (`Foo`/`class:Foo` for a named class, `default`/`default`
/// for an anonymous `export default class`).
fn build_class_units(
    class_node: Node,
    pos: Node,
    name: String,
    key: String,
    name_span: Option<NameSpan>,
    src: &[u8],
) -> Result<Vec<RawUnit>, ParseError> {
    let body = field(class_node, "body").ok_or(ParseError)?;

    let opening_brace_line = (0..body.child_count())
        .filter_map(|i| body.child(i))
        .find(|c| c.kind() == "{")
        .map(end_line)
        .ok_or(ParseError)?;

    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();

    // `method_signature` is a bodyless method: a `declare class`'s only
    // shape for a method, and also how a regular class spells an overload
    // signature ahead of its implementing `method_definition`. Either way
    // it's a method, not a field-like member riding along to one.
    let method_positions: Vec<usize> = members
        .iter()
        .enumerate()
        .filter(|(_, n)| {
            matches!(
                n.kind(),
                "method_definition" | "abstract_method_signature" | "method_signature"
            )
        })
        .map(|(i, _)| i)
        .collect();

    if method_positions.is_empty() {
        return Ok(vec![RawUnit {
            kind: DeclKind::Class,
            name,
            key,
            name_span,
            start_line: start_line(pos),
            syntactic_end: end_line(pos),
            func_name: None,
        }]);
    }

    let first_method_idx = method_positions[0];
    let head_end = members[..first_method_idx]
        .iter()
        .rev()
        .find(|n| {
            matches!(
                n.kind(),
                "public_field_definition"
                    | "field_definition"
                    | "index_signature"
                    | "class_static_block"
            )
        })
        .map(|n| end_line(*n))
        .unwrap_or(opening_brace_line);

    let mut units = vec![RawUnit {
        kind: DeclKind::Class,
        name: name.clone(),
        key,
        name_span,
        start_line: start_line(pos),
        syntactic_end: head_end,
        func_name: None,
    }];

    let last_method_idx = *method_positions.last().expect("checked non-empty above");
    let mut method_units = Vec::with_capacity(method_positions.len());
    for &mi in &method_positions {
        let method_node = members[mi];
        let (m_name, m_key, m_span) = classify_method(method_node, &name, src)?;
        let end = if mi == last_method_idx {
            end_line(pos)
        } else {
            end_line(method_node)
        };
        method_units.push(RawUnit {
            kind: DeclKind::Method,
            name: m_name,
            key: m_key,
            name_span: m_span,
            start_line: start_line(method_node),
            syntactic_end: end,
            func_name: None,
        });
    }
    units.extend(merge_method_overloads(method_units));

    Ok(units)
}

/// Merges consecutive method units sharing a key — an overload group
/// (bodyless `method_signature`s, or `method_signature`s plus the
/// implementing `method_definition`) — into one unit, the same way
/// [`merge_func_overloads`] does for top-level functions. Keying off
/// [`RawUnit::key`] (rather than a separate name tag, as
/// `merge_func_overloads` needs) is enough here: [`classify_method`] bakes
/// the accessor kind into the name/key (`C.get x` vs. `C.set x`), so a
/// getter and setter of the same property never collide, and this
/// function is only ever called on one class's own methods, so an
/// unrelated same-name method in a *different* class can never be mistaken
/// for an overload of this one.
fn merge_method_overloads(units: Vec<RawUnit>) -> Vec<RawUnit> {
    let mut out: Vec<RawUnit> = Vec::with_capacity(units.len());
    for unit in units {
        if let Some(prev) = out.last_mut()
            && prev.key == unit.key
        {
            prev.syntactic_end = prev.syntactic_end.max(unit.syntactic_end);
            continue;
        }
        out.push(unit);
    }
    out
}

fn classify_method(
    node: Node,
    class_name: &str,
    src: &[u8],
) -> Result<(String, String, Option<NameSpan>), ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let raw_name = text(name_node, src)?;

    let mut is_get = false;
    let mut is_set = false;
    for i in 0..node.child_count() {
        if let Some(c) = node.child(i) {
            match c.kind() {
                "get" => is_get = true,
                "set" => is_set = true,
                _ => {}
            }
        }
    }
    let prefix = if is_get {
        "get "
    } else if is_set {
        "set "
    } else {
        ""
    };

    let full_name = format!("{class_name}.{prefix}{raw_name}");
    let key = format!("method:{full_name}");
    Ok((full_name, key, maybe_span(name_node, src)))
}

fn classify_call_stmt(call: Node, stmt: Node, src: &[u8]) -> Result<Vec<RawUnit>, ParseError> {
    let function_node = field(call, "function").ok_or(ParseError)?;
    let (callee_text, callee_node) = match callee_name(function_node, src)? {
        // Not an identifier / member-expression chain underneath — a
        // parenthesized/arrow/function expression called immediately
        // (`(() => {})()`, `(function () {})()`) — an IIFE has no name of
        // its own to key on, so it gets one fixed identity rather than one
        // derived from its (arbitrary, often multi-line) body text.
        Callee::Iife(node) => {
            return Ok(vec![RawUnit::simple(
                DeclKind::Stmt,
                "iife".to_string(),
                "stmt:iife".to_string(),
                maybe_span(node, src),
                stmt,
            )]);
        }
        Callee::Named(text, node) => (strip_whitespace(&text), node),
    };
    // The key must be stable across reformatting a multi-line callee
    // (`focusManager\n  .setEventListener(...)`) and across a test
    // framework's `.only`/`.skip`/`.todo`/`.concurrent` modifier being
    // added or removed (`describe.only('x', ...)` keeps `stmt:describe:x`,
    // same as `describe('x', ...)`) — the modifier still shows in `name`.
    let key_callee = strip_test_modifiers(&callee_text);

    let first_arg = field(call, "arguments")
        .filter(|a| a.kind() == "arguments")
        .and_then(|a| a.named_child(0));
    let literal =
        first_arg.and_then(|a| string_literal_content(a, src).map(|content| (content, a)));

    // A top-level `describe('x', () => { ... })` — modifiers allowed
    // (`describe.only`/`.skip`/`.todo`/`.concurrent`) — with a string-literal
    // first argument and an arrow/function-expression second argument with a
    // block body splits into a head unit plus one unit per child (a test or
    // a lifecycle hook, see `build_describe_units`). `describe.each(table)('x',
    // fn)` never reaches here as `describe`: its callee drills down to the
    // chained call's own innermost callee, `describe.each` (`.each` isn't a
    // stripped modifier), so `key_callee` is `"describe.each"`, not
    // `"describe"`, and it falls through to the plain single-unit case below
    // untouched.
    if key_callee == "describe"
        && let Some((content, lit_node)) = &literal
        && let Some(callback) = describe_callback_arg(call)
    {
        let raw = text(*lit_node, src)?;
        let name = format!("{callee_text} {raw}");
        let key = format!("stmt:{key_callee}:{content}");
        return build_describe_units(stmt, name, key, maybe_span(callee_node, src), callback, src);
    }

    let (name, key) = match literal {
        Some((content, lit_node)) => {
            let raw = text(lit_node, src)?;
            (
                format!("{callee_text} {raw}"),
                format!("stmt:{key_callee}:{content}"),
            )
        }
        None => (callee_text.clone(), format!("stmt:{key_callee}")),
    };

    Ok(vec![RawUnit::simple(
        DeclKind::Stmt,
        name,
        key,
        maybe_span(callee_node, src),
        stmt,
    )])
}

/// Returns `describe(...)`'s second argument when it's shaped like a test
/// callback — an `arrow_function` or `function_expression` with a
/// `statement_block` body — so [`classify_call_stmt`] knows whether to split
/// this `describe` (see [`build_describe_units`]) or leave it as a single
/// unit. An expression-bodied arrow (`describe('x', () => foo())`) or any
/// non-function second argument isn't split.
fn describe_callback_arg(call: Node) -> Option<Node> {
    let second_arg = field(call, "arguments")
        .filter(|a| a.kind() == "arguments")
        .and_then(|a| a.named_child(1))?;
    if !matches!(second_arg.kind(), "arrow_function" | "function_expression") {
        return None;
    }
    let body = field(second_arg, "body")?;
    (body.kind() == "statement_block").then_some(second_arg)
}

/// Splits a top-level `describe(...)` call into its head unit (from
/// `describe(` up to just before the first child) plus one unit per child
/// directly in the callback body — an `expression_statement` whose
/// (`await`-unwrapped) call's callee, after [`strip_test_modifiers`], is
/// exactly `it`, `test`, `describe`, `beforeAll`, `beforeEach`, `afterEach`,
/// or `afterAll` (see [`classify_describe_child`]). A lifecycle hook is a
/// child wherever it sits — before the first test, between two tests, or
/// after the last one — never absorbed into the head or a neighboring test,
/// so editing only the hook never makes the test next to it look modified.
/// The split has the same head-plus-members shape as [`build_class_units`]'s
/// class split: everything before the first child (a shared `const`, a
/// helper function, ...) rides along into the head, exactly like a class's
/// fields before its first method; a non-test, non-hook statement *between*
/// two children rides along into whichever child follows, for the same
/// reason a class field between two methods does — it simply isn't
/// unit-triggering, so the shared partition machinery carries it forward
/// (and the same is true after the *last* child, e.g. a stray statement
/// after a trailing `afterAll`: it rides backward into that last child,
/// same as any trailing content belongs to the last unit). A *comment*
/// immediately before the first child is the one exception: it rides along
/// into that child, not the head — same as a doc comment on a method — so
/// `head_end` is the last *non-comment* member before the first child (or
/// the body's opening `{` if there is none), never the comment itself.
/// Nesting only ever goes one level deep: a child `describe` becomes one
/// unit covering its *entire* body, never split further (see this module's
/// doc for why). If the `describe` has no `it`/`test`/`describe`/hook
/// children at all, it stays a single unit exactly as it was before this
/// split existed — a body of hooks only (no tests) still splits into head
/// plus one unit per hook, since a hook is a child regardless of what else
/// is (or isn't) around it.
fn build_describe_units(
    pos: Node,
    outer_name: String,
    outer_key: String,
    outer_span: Option<NameSpan>,
    callback: Node,
    src: &[u8],
) -> Result<Vec<RawUnit>, ParseError> {
    let body = field(callback, "body").ok_or(ParseError)?;
    let opening_brace_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;

    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();

    let mut children = Vec::new();
    for (i, member) in members.iter().enumerate() {
        if let Some(child) = classify_describe_child(*member, src)? {
            children.push((i, child));
        }
    }

    if children.is_empty() {
        return Ok(vec![RawUnit::simple(
            DeclKind::Stmt,
            outer_name,
            outer_key,
            outer_span,
            pos,
        )]);
    }

    let first_child_idx = children[0].0;
    // A comment right before the first child (a doc comment on the test
    // it's about to introduce) rides along into that child, not the head —
    // same as a doc comment immediately before a class's first method — so
    // it's skipped as a head_end candidate, same as `build_class_units`
    // skips a decorator/doc comment there.
    let head_end = members[..first_child_idx]
        .iter()
        .rev()
        .find(|n| n.kind() != "comment")
        .map(|n| end_line(*n))
        .unwrap_or(opening_brace_line);

    let mut units = vec![RawUnit {
        kind: DeclKind::Stmt,
        name: outer_name,
        key: outer_key.clone(),
        name_span: outer_span,
        start_line: start_line(pos),
        syntactic_end: head_end,
        func_name: None,
    }];

    let last_child = children.len() - 1;
    for (i, (_, child)) in children.into_iter().enumerate() {
        // The last child owns the whole top-level statement's own end line
        // (the closing `});`), same as `build_class_units`'s last method
        // owns the class's closing `}`.
        let end = if i == last_child {
            end_line(pos)
        } else {
            end_line(child.stmt)
        };
        units.push(RawUnit {
            kind: DeclKind::Stmt,
            name: child.name,
            key: format!("{outer_key}/{}", child.key_suffix),
            name_span: child.name_span,
            start_line: start_line(child.stmt),
            syntactic_end: end,
            func_name: None,
        });
    }

    Ok(units)
}

/// One `describe(...)` callback statement classified as a child (a test or
/// a lifecycle hook — see [`build_describe_units`]).
struct DescribeChild<'a> {
    stmt: Node<'a>,
    name: String,
    /// Everything after `outer_key/` in the child's own key — the stripped
    /// callee plus, if the first argument is a string literal, `:content`
    /// (e.g. `it:name`, or just `it` when the first argument isn't a plain
    /// string — the usual case for a lifecycle hook, so its `key_suffix`
    /// is typically just its own callee, e.g. `beforeEach`).
    key_suffix: String,
    name_span: Option<NameSpan>,
}

/// Classifies one statement directly in a `describe` callback body as a
/// child trigger, or `None` if it isn't one — the same "isn't
/// unit-triggering, rides along" fallback as any other non-member content
/// (see [`build_describe_units`]'s doc). A trigger is an
/// `expression_statement` whose (`await`-unwrapped) call's callee, after
/// [`strip_test_modifiers`], is *exactly* `it`, `test`, `describe`,
/// `beforeAll`, `beforeEach`, `afterEach`, or `afterAll` — so
/// `it.only(...)`/`test.skip(...)`/`describe.concurrent(...)` count, but
/// `it.each(...)(...)` doesn't (its callee drills down to the chained
/// call's own innermost callee, `it.each`, same reasoning as
/// `describe.each` at the top level) — nor does a call to anything else
/// (`beforeEach` misspelled, a helper, ...), which simply isn't a trigger
/// and rides along like any other non-member content.
fn classify_describe_child<'a>(
    node: Node<'a>,
    src: &[u8],
) -> Result<Option<DescribeChild<'a>>, ParseError> {
    if node.kind() != "expression_statement" {
        return Ok(None);
    }
    let mut inner = node.named_child(0).ok_or(ParseError)?;
    if inner.kind() == "await_expression"
        && let Some(awaited) = inner.named_child(0)
    {
        inner = awaited;
    }
    if inner.kind() != "call_expression" {
        return Ok(None);
    }
    let function_node = field(inner, "function").ok_or(ParseError)?;
    let (callee_text, callee_node) = match callee_name(function_node, src)? {
        Callee::Iife(_) => return Ok(None),
        Callee::Named(text, node) => (strip_whitespace(&text), node),
    };
    let key_callee = strip_test_modifiers(&callee_text);
    if !matches!(
        key_callee,
        "it" | "test" | "describe" | "beforeAll" | "beforeEach" | "afterEach" | "afterAll"
    ) {
        return Ok(None);
    }
    let key_callee = key_callee.to_string();

    let first_arg = field(inner, "arguments")
        .filter(|a| a.kind() == "arguments")
        .and_then(|a| a.named_child(0));
    let literal =
        first_arg.and_then(|a| string_literal_content(a, src).map(|content| (content, a)));

    let (name, key_suffix) = match literal {
        Some((content, lit_node)) => {
            let raw = text(lit_node, src)?;
            (
                format!("{callee_text} {raw}"),
                format!("{key_callee}:{content}"),
            )
        }
        None => (callee_text.clone(), key_callee),
    };

    Ok(Some(DescribeChild {
        stmt: node,
        name,
        key_suffix,
        name_span: maybe_span(callee_node, src),
    }))
}

/// [`callee_name`]'s result: either a named callee, or a signal that the
/// callee isn't identifier/member-expression shaped at all (an IIFE).
enum Callee<'a> {
    Named(String, Node<'a>),
    Iife(Node<'a>),
}

/// The callee "name" of a call expression's `function` field: the plain
/// text for a simple identifier or a non-chained member expression
/// (`focusManager.setEventListener`), or — for a chained call
/// (`createRoot(x).render(...)`) — the innermost call's own callee
/// (`createRoot`), found by drilling through `member_expression.object`/
/// `call_expression.function` until hitting something else. That
/// "something else" is [`Callee::Iife`] unless it's a plain `identifier`:
/// a `member_expression` chain always bottoms out in an identifier already
/// (`a.b.c` is `member_expression{member_expression{identifier}}`, never
/// itself an intermediate call), so anything other than an identifier at
/// the bottom — a `parenthesized_expression`, `arrow_function`,
/// `function_expression`, etc. — means the call was on the immediate
/// result of an expression with no name of its own, i.e. an IIFE. This
/// deliberately doesn't unwrap a parenthesized *name*
/// (`(a.b)()`) either — `(...)()`'s shape as written is what's being
/// classified, not what it could be simplified to.
fn callee_name<'a>(function_node: Node<'a>, src: &[u8]) -> Result<Callee<'a>, ParseError> {
    match function_node.kind() {
        "call_expression" => {
            let inner = field(function_node, "function").ok_or(ParseError)?;
            callee_name(inner, src)
        }
        "member_expression" => {
            let object = field(function_node, "object").ok_or(ParseError)?;
            if object.kind() == "call_expression" {
                let inner = field(object, "function").ok_or(ParseError)?;
                callee_name(inner, src)
            } else {
                Ok(Callee::Named(text(function_node, src)?, function_node))
            }
        }
        "identifier" => Ok(Callee::Named(text(function_node, src)?, function_node)),
        _ => Ok(Callee::Iife(function_node)),
    }
}

/// Test-framework modifier segments this module's `Stmt` key treats as
/// transparent — `describe.only('x', ...)` keys the same as
/// `describe('x', ...)` (see [`classify_call_stmt`]).
const TEST_MODIFIER_SUFFIXES: [&str; 4] = [".only", ".skip", ".todo", ".concurrent"];

fn strip_test_modifiers(callee: &str) -> &str {
    let mut s = callee;
    while let Some(stripped) = TEST_MODIFIER_SUFFIXES
        .iter()
        .find_map(|suf| s.strip_suffix(suf))
    {
        if stripped.is_empty() {
            break;
        }
        s = stripped;
    }
    s
}

fn string_literal_content(node: Node, src: &[u8]) -> Option<String> {
    match node.kind() {
        "string" => text(node, src).ok().map(|t| strip_outer_quote(&t)),
        "template_string" => {
            let mut cursor = node.walk();
            // A template literal counts as a plain string argument only
            // without a `${...}` substitution — one makes its value
            // dynamic, so there's no fixed content for `Decl::key`/`name`
            // to key on.
            if node
                .named_children(&mut cursor)
                .any(|c| c.kind() == "template_substitution")
            {
                return None;
            }
            text(node, src).ok().map(|t| strip_backticks(&t))
        }
        _ => None,
    }
}

fn strip_outer_quote(s: &str) -> String {
    let bytes = s.as_bytes();
    if bytes.len() >= 2 {
        let first = bytes[0];
        if (first == b'\'' || first == b'"') && bytes[bytes.len() - 1] == first {
            return s[1..s.len() - 1].to_string();
        }
    }
    s.to_string()
}

fn strip_backticks(s: &str) -> String {
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0] == b'`' && bytes[bytes.len() - 1] == b'`' {
        return s[1..s.len() - 1].to_string();
    }
    s.to_string()
}

/// Merges a run of consecutive `Func` candidates (see
/// [`RawUnit::func_name`]) sharing a name into a single unit: the first
/// occurrence's kind/name/key/name_span/start_line survive, and
/// `syntactic_end` becomes the run's max (i.e. the last occurrence's, since
/// units are already in source order) — covering both a
/// signatures-then-implementation overload group and a `.d.ts`'s
/// signatures-only group (`declare function` included).
fn merge_func_overloads(units: Vec<RawUnit>) -> Vec<RawUnit> {
    let mut out: Vec<RawUnit> = Vec::with_capacity(units.len());
    for unit in units {
        let merge_into_prev = match (
            &unit.func_name,
            out.last().and_then(|l| l.func_name.as_deref()),
        ) {
            (Some(n), Some(p)) => n == p,
            _ => false,
        };
        if merge_into_prev {
            let last = out
                .last_mut()
                .expect("merge_into_prev implies out is non-empty");
            last.syntactic_end = last.syntactic_end.max(unit.syntactic_end);
        } else {
            out.push(unit);
        }
    }
    out
}

impl SameLineUnit for RawUnit {
    fn start_line(&self) -> u32 {
        self.start_line
    }

    fn syntactic_end(&self) -> u32 {
        self.syntactic_end
    }

    fn set_syntactic_end(&mut self, end: u32) {
        self.syntactic_end = end;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match TypeScriptLanguage.decls(src.as_bytes()) {
            Ok(d) => d,
            Err(e) => panic!("expected successful parse, got {e:?}\nsrc:\n{src}"),
        }
    }

    fn tsx_decls(src: &str) -> Vec<Decl> {
        match TsxLanguage.decls(src.as_bytes()) {
            Ok(d) => d,
            Err(e) => panic!("expected successful parse, got {e:?}\nsrc:\n{src}"),
        }
    }

    fn js_decls(src: &str) -> Vec<Decl> {
        match JavaScriptLanguage.decls(src.as_bytes()) {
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

    fn line_count(src: &str) -> u32 {
        partition::line_starts(src.as_bytes()).len() as u32
    }

    /// Property: the decls returned for any source are sorted, contiguous,
    /// gap-free, start at line 1, and end at the file's line count. (No
    /// requirement that decls start with a `Header`, unlike Go: a `.ts`
    /// file can have `syntactic_end: None` and no leading blank line — see
    /// this module's doc.)
    fn assert_partitions(decls: &[Decl], line_count: u32) {
        assert!(!decls.is_empty(), "must have at least one unit");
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

    // --- extension dispatch (lib.rs) is covered in lib.rs's own tests;
    // these are TypeScript/TSX-specific behaviors. ---

    #[test]
    fn imports_and_directive_form_the_header() {
        let src = "'use client';\nimport a from 'a';\nexport { x } from 'y';\n\nfunction f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.name, "");
        assert_eq!(h.name_span, None);
        assert_eq!(h.end_line, 4);
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 5);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn no_header_ish_content_means_no_header_decl() {
        let src = "function f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "header"));
        assert_eq!(find(&d, "func:f").start_line, 1);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn late_import_rides_along_with_the_next_unit() {
        let src = "function f() {}\n\nimport a from 'a';\nfunction g() {}\n";
        let d = decls(src);
        let f = find(&d, "func:f");
        assert_eq!(f.end_line, 2, "trailing blank line belongs to f");
        let g = find(&d, "func:g");
        assert_eq!(
            g.start_line, 3,
            "the late import rides along into g, not its own unit"
        );
        assert!(d.iter().all(|x| x.key != "header"));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn re_export_only_barrel_file_is_header_only() {
        let src = "export { a } from './a';\nexport * from './b';\nexport { c };\n";
        let d = decls(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].key, "header");
        assert_eq!(d[0].end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn leading_comment_with_no_other_header_content_belongs_to_the_first_unit() {
        let src = "// hello\nfunction f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "header"));
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 1);
        assert_eq!(f.end_line, 2);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn plain_function_declaration() {
        let d = decls("function f() {}\n");
        let f = find(&d, "func:f");
        assert_eq!(f.name, "f");
        assert_eq!(f.kind, DeclKind::Func);
    }

    #[test]
    fn overloads_and_implementation_merge_into_one_unit() {
        let src = "function f(a: number): void;\nfunction f(a: string): void;\nfunction f(a: any) {\n  void a;\n}\n";
        let d = decls(src);
        let all_f: Vec<_> = d.iter().filter(|x| x.key.starts_with("func:f")).collect();
        assert_eq!(
            all_f.len(),
            1,
            "overloads + impl must merge into one unit: {d:#?}"
        );
        assert_eq!(all_f[0].start_line, 1);
        assert_eq!(all_f[0].end_line, line_count(src));
    }

    #[test]
    fn declare_function_overloads_with_no_implementation_still_merge() {
        let src = "declare function f(a: number): void;\ndeclare function f(a: string): void;\n";
        let d = decls(src);
        let all_f: Vec<_> = d.iter().filter(|x| x.key.starts_with("func:f")).collect();
        assert_eq!(all_f.len(), 1, "{d:#?}");
        assert_eq!(all_f[0].start_line, 1);
        assert_eq!(all_f[0].end_line, 2);
    }

    #[test]
    fn export_and_declare_do_not_affect_key() {
        let a = decls("function f() {}\n");
        let b = decls("export function f() {}\n");
        assert_eq!(find(&a, "func:f").key, find(&b, "func:f").key);

        let c = decls("function F() {}\n");
        let e = decls("const F = () => {};\n");
        assert_eq!(find(&c, "func:F").key, find(&e, "func:F").key);
    }

    #[test]
    fn const_with_arrow_value_is_func() {
        let d = decls("const f = () => {};\n");
        let f = find(&d, "func:f");
        assert_eq!(f.kind, DeclKind::Func);
    }

    #[test]
    fn const_with_non_function_value_is_const() {
        let d = decls("const x = 1;\n");
        let x = find(&d, "const:x");
        assert_eq!(x.kind, DeclKind::Const);
        assert_eq!(x.name, "x");
    }

    #[test]
    fn let_and_var_are_both_var_kind() {
        let a = decls("let x = 1;\n");
        assert_eq!(find(&a, "var:x").kind, DeclKind::Var);
        let b = decls("var y = 1;\n");
        assert_eq!(find(&b, "var:y").kind, DeclKind::Var);
    }

    #[test]
    fn destructuring_declarators_use_the_first_identifier() {
        let a = decls("const { a, b } = x;\n");
        assert_eq!(find(&a, "const:a").name, "a");
        let b = decls("const [a] = x;\n");
        assert_eq!(find(&b, "const:a").name, "a");
    }

    #[test]
    fn interface_type_enum_kinds() {
        let d = decls("interface P {\n  x: number;\n}\n\ntype T = number;\n\nenum E { A, B }\n");
        assert_eq!(find(&d, "interface:P").kind, DeclKind::Interface);
        assert_eq!(find(&d, "type:T").kind, DeclKind::Type);
        assert_eq!(find(&d, "enum:E").kind, DeclKind::Enum);
        assert_partitions(
            &d,
            line_count("interface P {\n  x: number;\n}\n\ntype T = number;\n\nenum E { A, B }\n"),
        );
    }

    #[test]
    fn namespace_and_declare_module_and_declare_global() {
        let a = decls("namespace Foo {\n  export const x = 1;\n}\n");
        let ns = find(&a, "namespace:Foo");
        assert_eq!(ns.kind, DeclKind::Namespace);
        assert_eq!(ns.name, "Foo");

        let b = decls("declare module 'foo' {\n  export function f(): void;\n}\n");
        let m = find(&b, "namespace:foo");
        assert_eq!(m.name, "foo");

        let c = decls("declare global {\n  interface Window {}\n}\n");
        let g = find(&c, "namespace:global");
        assert_eq!(g.name, "global");
    }

    #[test]
    fn export_namespace_uses_the_same_key_as_bare_namespace() {
        let a = decls("namespace Foo {\n  export const x = 1;\n}\n");
        let b = decls("export namespace Foo {\n  export const x = 1;\n}\n");
        assert_eq!(find(&a, "namespace:Foo").key, find(&b, "namespace:Foo").key);
    }

    #[test]
    fn class_with_no_methods_is_a_single_unit() {
        let src = "class C {\n  a = 1;\n}\n";
        let d = decls(src);
        let c = find(&d, "class:C");
        assert_eq!(c.kind, DeclKind::Class);
        assert_eq!(c.start_line, 1);
        assert_eq!(c.end_line, line_count(src));
        assert!(d.iter().all(|x| x.kind != DeclKind::Method));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn empty_class_is_a_single_unit() {
        let src = "class C {\n}\n";
        let d = decls(src);
        assert_eq!(d.len(), 1);
        assert_eq!(find(&d, "class:C").kind, DeclKind::Class);
    }

    #[test]
    fn class_split_fields_at_top_and_between_methods() {
        let src = "class C {\n  a = 1;\n  b = 2;\n\n  m() {}\n\n  c = 3;\n\n  n() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "class:C");
        // Fields at the top belong to the head; the head ends at the last
        // field before the first method (line 3), plus its own trailing
        // blank (line 4).
        assert_eq!(head.start_line, 1);
        assert_eq!(head.end_line, 4);
        let m = find(&d, "method:C.m");
        assert_eq!(m.start_line, 5);
        // `m`'s own end (line 5) plus its trailing blank (6); the field
        // `c = 3` (7) and its trailing blank (8) ride along into `n`.
        assert_eq!(m.end_line, 6);
        let n = find(&d, "method:C.n");
        assert_eq!(n.start_line, 7);
        // The last method must own the closing `}`.
        assert_eq!(n.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn class_with_no_members_before_first_method_head_ends_at_opening_brace() {
        let src = "class C {\n  m() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "class:C");
        assert_eq!(head.start_line, 1);
        assert_eq!(head.end_line, 1, "head ends at the opening brace line");
        let m = find(&d, "method:C.m");
        assert_eq!(m.start_line, 2);
        assert_eq!(m.end_line, line_count(src));
    }

    #[test]
    fn decorator_and_doc_comment_on_a_method_ride_along_with_it() {
        let src = "class C {\n  m() {}\n\n  /** doc */\n  @deco\n  n() {}\n}\n";
        let d = decls(src);
        let m = find(&d, "method:C.m");
        assert_eq!(m.end_line, 3, "blank line after m belongs to m");
        let n = find(&d, "method:C.n");
        assert_eq!(
            n.start_line, 4,
            "doc comment and decorator ride along with n"
        );
        assert_eq!(n.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn accessor_and_constructor_keys() {
        let src = "class C {\n  get x() { return 1; }\n\n  static set y(v: number) {}\n\n  constructor() {}\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "method:C.get x").name, "C.get x");
        assert_eq!(find(&d, "method:C.set y").name, "C.set y");
        assert_eq!(find(&d, "method:C.constructor").name, "C.constructor");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn private_and_computed_method_names() {
        let src = "class C {\n  #priv() {}\n\n  [Symbol.iterator]() {}\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "method:C.#priv").name, "C.#priv");
        assert_eq!(
            find(&d, "method:C.[Symbol.iterator]").name,
            "C.[Symbol.iterator]"
        );
    }

    #[test]
    fn abstract_class_and_abstract_method_signature_are_units() {
        let src = "abstract class C {\n  abstract m(): void;\n\n  n() {}\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "class:C").kind, DeclKind::Class);
        assert_eq!(find(&d, "method:C.m").kind, DeclKind::Method);
        assert_eq!(find(&d, "method:C.n").kind, DeclKind::Method);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn same_line_join_statements() {
        let src = "const a = 1; const b = 2;\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "const:b"), "{d:#?}");
        let a = find(&d, "const:a");
        assert_eq!(a.start_line, 1);
        assert_eq!(a.end_line, 1);
    }

    #[test]
    fn same_line_join_one_line_class() {
        let src = "class A { a() {} b() {} }\n";
        let d = decls(src);
        assert_eq!(
            d.len(),
            1,
            "the whole one-line class merges into a single unit: {d:#?}"
        );
        assert_eq!(d[0].kind, DeclKind::Class);
        assert_eq!(d[0].key, "class:A");
    }

    #[test]
    fn anonymous_default_export_kinds() {
        assert_eq!(
            find(&decls("export default () => {};\n"), "default").kind,
            DeclKind::Func
        );
        assert_eq!(
            find(&decls("export default function () {}\n"), "default").kind,
            DeclKind::Func
        );
        assert_eq!(
            find(&decls("export default class {\n  m() {}\n}\n"), "default").kind,
            DeclKind::Class
        );
        assert_eq!(
            find(&decls("export default 42;\n"), "default").kind,
            DeclKind::Const
        );
        assert_eq!(
            find(&decls("export default { a: 1 };\n"), "default").kind,
            DeclKind::Const
        );
    }

    #[test]
    fn named_default_export_uses_normal_naming() {
        let f = decls("export default function foo() {}\n");
        assert_eq!(find(&f, "func:foo").name, "foo");
        let c = decls("export default class Foo {\n  m() {}\n}\n");
        assert_eq!(find(&c, "class:Foo").name, "Foo");
    }

    #[test]
    fn describe_call_statement() {
        let d = decls("describe('a thing', () => {});\n");
        let s = find(&d, "stmt:describe:a thing");
        assert_eq!(s.kind, DeclKind::Stmt);
        assert_eq!(s.name, "describe 'a thing'");
    }

    #[test]
    fn describe_splits_into_head_plus_children() {
        let src = "describe('outer', () => {\n  beforeEach(() => {});\n\n  it('a', () => {});\n\n  it('b', () => {});\n});\n";
        let d = decls(src);
        let head = find(&d, "stmt:describe:outer");
        assert_eq!(head.kind, DeclKind::Stmt);
        assert_eq!(head.name, "describe 'outer'");
        assert_eq!(head.start_line, 1);
        // `beforeEach` is a child in its own right (wherever it appears), so
        // the head ends right at the opening brace.
        assert_eq!(head.end_line, 1);
        let before_each = find(&d, "stmt:describe:outer/beforeEach");
        assert_eq!(before_each.name, "beforeEach");
        assert_eq!(before_each.start_line, 2);
        assert_eq!(before_each.end_line, 3);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.name, "it 'a'");
        assert_eq!(a.start_line, 4);
        assert_eq!(a.end_line, 5);
        let b = find(&d, "stmt:describe:outer/it:b");
        assert_eq!(b.start_line, 6);
        // The last child owns the whole statement's own end line, i.e. the
        // closing `});`.
        assert_eq!(b.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_mid_non_test_statement_rides_into_next_child() {
        let src = "describe('outer', () => {\n  it('a', () => {});\n\n  const helper = 1;\n  it('b', () => {\n    void helper;\n  });\n});\n";
        let d = decls(src);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.start_line, 2);
        assert_eq!(a.end_line, 3);
        let b = find(&d, "stmt:describe:outer/it:b");
        assert_eq!(
            b.start_line, 4,
            "the const between a and b rides along into b, like a class field between methods: {d:#?}"
        );
        assert_eq!(b.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn nested_describe_is_kept_as_a_single_child_unit() {
        let src = "describe('outer', () => {\n  it('a', () => {});\n\n  describe('inner', () => {\n    it('b', () => {});\n  });\n});\n";
        let d = decls(src);
        assert!(
            d.iter().all(|x| !x.key.contains("inner/")),
            "a nested describe must not itself be split: {d:#?}"
        );
        let inner = find(&d, "stmt:describe:outer/describe:inner");
        assert_eq!(inner.name, "describe 'inner'");
        assert_eq!(
            inner.end_line,
            line_count(src),
            "the inner describe (as one unit) owns the outer's closing brace"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_modifiers_are_stripped_from_keys_but_kept_in_names() {
        let src = "describe.only('outer', () => {\n  it.skip('a', () => {});\n});\n";
        let d = decls(src);
        let head = find(&d, "stmt:describe:outer");
        assert_eq!(head.name, "describe.only 'outer'");
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.name, "it.skip 'a'");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_each_is_not_split() {
        let src = "describe.each(table)('outer', () => {\n  it('a', () => {});\n});\n";
        let d = decls(src);
        assert_eq!(d.len(), 1, "describe.each must not be split: {d:#?}");
        let s = find(&d, "stmt:describe.each:outer");
        assert_eq!(s.name, "describe.each 'outer'");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_with_non_string_first_arg_or_non_function_second_arg_is_not_split() {
        let a = decls("describe(name, () => {\n  it('a', () => {});\n});\n");
        assert_eq!(a.len(), 1, "{a:#?}");
        assert_eq!(a[0].key, "stmt:describe");

        let b = decls("describe('outer', table);\n");
        assert_eq!(b.len(), 1, "{b:#?}");
        assert_eq!(find(&b, "stmt:describe:outer").kind, DeclKind::Stmt);
    }

    #[test]
    fn describe_with_no_children_stays_a_single_unit() {
        // A hook is a child (see the tests below), so this needs a body with
        // neither a test nor a hook to stay a single unit.
        let src = "describe('outer', () => {\n  const helper = 1;\n});\n";
        let d = decls(src);
        assert_eq!(d.len(), 1, "{d:#?}");
        let s = find(&d, "stmt:describe:outer");
        assert_eq!(s.end_line, line_count(src));
    }

    #[test]
    fn describe_with_only_hooks_still_splits() {
        let src =
            "describe('outer', () => {\n  beforeEach(() => {});\n  afterEach(() => {});\n});\n";
        let d = decls(src);
        let before_each = find(&d, "stmt:describe:outer/beforeEach");
        assert_eq!(before_each.name, "beforeEach");
        let after_each = find(&d, "stmt:describe:outer/afterEach");
        assert_eq!(after_each.name, "afterEach");
        assert_eq!(
            after_each.end_line,
            line_count(src),
            "the last hook owns the statement's closing brace, same as a test would"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_shared_const_before_first_child_stays_in_the_head() {
        let src = "describe('outer', () => {\n  const helper = 1;\n\n  it('a', () => {});\n});\n";
        let d = decls(src);
        let head = find(&d, "stmt:describe:outer");
        assert_eq!(
            head.end_line, 3,
            "the shared const and its trailing blank line belong to the head"
        );
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.start_line, 4);
        assert_eq!(a.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_leading_hook_is_its_own_child_not_part_of_the_head() {
        let src =
            "describe('outer', () => {\n  beforeEach(() => {});\n\n  it('a', () => {});\n});\n";
        let d = decls(src);
        let head = find(&d, "stmt:describe:outer");
        assert_eq!(
            head.end_line, 1,
            "head ends at the opening brace; the leading hook is a child, not head content"
        );
        let before_each = find(&d, "stmt:describe:outer/beforeEach");
        assert_eq!(before_each.name, "beforeEach");
        assert_eq!(before_each.start_line, 2);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_mid_hook_is_its_own_child() {
        let src = "describe('outer', () => {\n  it('a', () => {});\n\n  beforeEach(() => {});\n\n  it('b', () => {});\n});\n";
        let d = decls(src);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.end_line, 3);
        let before_each = find(&d, "stmt:describe:outer/beforeEach");
        assert_eq!(before_each.start_line, 4);
        assert_eq!(before_each.end_line, 5);
        let b = find(&d, "stmt:describe:outer/it:b");
        assert_eq!(b.start_line, 6);
        assert_eq!(b.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_duplicate_hooks_dedupe() {
        let src = "describe('outer', () => {\n  beforeEach(() => {});\n  beforeEach(() => {});\n  it('a', () => {});\n});\n";
        let d = decls(src);
        assert!(d.iter().any(|x| x.key == "stmt:describe:outer/beforeEach"));
        assert!(
            d.iter()
                .any(|x| x.key == "stmt:describe:outer/beforeEach#2")
        );
        find(&d, "stmt:describe:outer/it:a");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn one_line_describe_partitions_without_error() {
        let src = "describe('x', () => { it('a', () => {}); it('b', () => {}); });\n";
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        // Same-line merge collapses everything sharing the one line into a
        // single unit, same as a one-line class.
        assert_eq!(d.len(), 1, "{d:#?}");
        assert_eq!(d[0].key, "stmt:describe:x");
    }

    #[test]
    fn test_children_are_recognized() {
        let src = "describe('outer', () => {\n  test('a', () => {});\n});\n";
        let d = decls(src);
        let t = find(&d, "stmt:describe:outer/test:a");
        assert_eq!(t.name, "test 'a'");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn duplicate_child_keys_dedupe() {
        let src = "describe('outer', () => {\n  it('a', () => {});\n  it('a', () => {});\n});\n";
        let d = decls(src);
        let all_a: Vec<_> = d
            .iter()
            .filter(|x| x.key.starts_with("stmt:describe:outer/it:a"))
            .collect();
        assert_eq!(all_a.len(), 2, "{d:#?}");
        assert!(all_a.iter().any(|x| x.key == "stmt:describe:outer/it:a"));
        assert!(all_a.iter().any(|x| x.key == "stmt:describe:outer/it:a#2"));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn await_describe_is_still_split() {
        let src = "await describe('outer', () => {\n  it('a', () => {});\n});\n";
        let d = decls(src);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.name, "it 'a'");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_split_works_under_tsx_grammar() {
        let src = "describe('outer', () => {\n  it('a', () => {});\n});\n";
        let d = tsx_decls(src);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.name, "it 'a'");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_comment_before_first_child_belongs_to_the_child_not_the_head() {
        let src = "describe('outer', () => {\n  const helper = 1;\n\n  // doc for a\n  it('a', () => {});\n});\n";
        let d = decls(src);
        let head = find(&d, "stmt:describe:outer");
        // The shared `const` and its trailing blank line belong to the head;
        // the doc comment right before `it('a', ...)` does not.
        assert_eq!(head.end_line, 3);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(
            a.start_line, 4,
            "the doc comment rides along with the child it documents, not the head"
        );
        assert_eq!(a.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_comment_on_same_line_as_first_child_does_not_swallow_it() {
        // Regression: when the comment right before the first child was a
        // head_end candidate, `/* a */ it('a', ...)` made the head's own end
        // land on the same line as `it('a', ...)`'s start, and
        // `merge_same_line` folded the whole child into the head.
        let src = "describe('outer', () => {\n  /* a */ it('a', () => {});\n\n  it('b', () => {});\n});\n";
        let d = decls(src);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.name, "it 'a'");
        let b = find(&d, "stmt:describe:outer/it:b");
        assert_eq!(b.start_line, 4);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_with_function_expression_callback_including_async() {
        let a = decls("describe('outer', function () {\n  it('a', function () {});\n});\n");
        assert_eq!(find(&a, "stmt:describe:outer/it:a").name, "it 'a'");

        let b = decls("describe('outer', async function () {\n  it('b', async () => {});\n});\n");
        assert_eq!(find(&b, "stmt:describe:outer/it:b").name, "it 'b'");
    }

    #[test]
    fn describe_trailing_non_trigger_statement_rides_into_the_last_child() {
        // `cleanup()` is neither a test nor a lifecycle hook, so it isn't a
        // child trigger — it rides backward into the last real child, same
        // as any other non-triggering content between/after children.
        let src = "describe('outer', () => {\n  it('a', () => {});\n\n  it('b', () => {});\n\n  cleanup();\n});\n";
        let d = decls(src);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.end_line, 3);
        let b = find(&d, "stmt:describe:outer/it:b");
        assert_eq!(b.start_line, 4);
        assert_eq!(
            b.end_line,
            line_count(src),
            "the trailing cleanup() call and the statement's closing brace belong to the last child"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_trailing_after_all_is_the_last_child_and_owns_the_closing_brace() {
        let src = "describe('outer', () => {\n  it('a', () => {});\n\n  it('b', () => {});\n\n  afterAll(() => {});\n});\n";
        let d = decls(src);
        let a = find(&d, "stmt:describe:outer/it:a");
        assert_eq!(a.end_line, 3);
        let b = find(&d, "stmt:describe:outer/it:b");
        assert_eq!(b.start_line, 4);
        assert_eq!(
            b.end_line, 5,
            "afterAll is its own child now, not absorbed into the preceding test"
        );
        let after_all = find(&d, "stmt:describe:outer/afterAll");
        assert_eq!(after_all.name, "afterAll");
        assert_eq!(after_all.start_line, 6);
        assert_eq!(
            after_all.end_line,
            line_count(src),
            "the trailing afterAll owns the statement's closing brace"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn describe_child_it_each_is_not_a_test_child() {
        let src = "describe('outer', () => {\n  it.each([1, 2])('x', () => {});\n\n  it('a', () => {});\n});\n";
        let d = decls(src);
        assert!(
            d.iter().all(|x| !x.key.ends_with("/it:x")),
            "it.each(...) must not itself become a test-child unit: {d:#?}"
        );
        find(&d, "stmt:describe:outer/it:a");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn duplicate_top_level_describe_names_dedupe_keys_in_declaration_order() {
        // Documents current behavior, not a spec requirement: the shared
        // `dedupe_keys` pass runs over the final flat decl list in source
        // order, so the second `describe('o', ...)`'s head and its own
        // child each independently pick up their own `#2`.
        let src = "describe('o', () => {\n  it('a', () => {});\n});\n\ndescribe('o', () => {\n  it('a', () => {});\n});\n";
        let d = decls(src);
        let keys: Vec<&str> = d.iter().map(|x| x.key.as_str()).collect();
        assert_eq!(
            keys,
            vec![
                "stmt:describe:o",
                "stmt:describe:o/it:a",
                "stmt:describe:o#2",
                "stmt:describe:o/it:a#2",
            ],
            "{d:#?}"
        );
    }

    #[test]
    fn plain_identifier_call_statement() {
        let d = decls("createRoot(x);\n");
        let s = find(&d, "stmt:createRoot");
        assert_eq!(s.name, "createRoot");
    }

    #[test]
    fn member_callee_call_statement() {
        let d = decls("focusManager.setEventListener(fn);\n");
        let s = find(&d, "stmt:focusManager.setEventListener");
        assert_eq!(s.name, "focusManager.setEventListener");
    }

    #[test]
    fn chained_call_uses_the_innermost_callee() {
        let d = decls("createRoot(x).render(y);\n");
        let s = find(&d, "stmt:createRoot");
        assert_eq!(s.name, "createRoot");
    }

    #[test]
    fn tsx_generic_cast_parses_under_plain_ts() {
        let d = decls("const x = <T>y;\n");
        assert_eq!(find(&d, "const:x").kind, DeclKind::Const);
    }

    #[test]
    fn tsx_jsx_parses_under_tsx_grammar() {
        let d = tsx_decls("const el = <div>hi</div>;\n");
        assert_eq!(find(&d, "const:el").kind, DeclKind::Const);
    }

    #[test]
    fn syntax_error_yields_parse_error() {
        let src = "function f( {\n";
        let err = TypeScriptLanguage.decls(src.as_bytes()).unwrap_err();
        assert_eq!(err, ParseError);
        assert_eq!(outline("bad.ts", src.as_bytes()), Outline::ParseError);
    }

    #[test]
    fn crlf_input_still_partitions_correctly() {
        let src = "function A() {\r\n}\r\n\r\nfunction B() {\r\n}\r\n";
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        assert_eq!(find(&d, "func:A").start_line, 1);
        assert_eq!(find(&d, "func:B").start_line, 4);
    }

    #[test]
    fn non_utf8_input_yields_parse_error() {
        let mut src = b"function f() { ".to_vec();
        src.push(0xff);
        src.push(0xfe);
        src.extend_from_slice(b" }\n");
        let err = TypeScriptLanguage.decls(&src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn nul_byte_input_yields_parse_error() {
        let src = b"function f() {}\n\0\n";
        let err = TypeScriptLanguage.decls(src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn partition_property_holds_for_all_fixtures() {
        for src in [
            "",
            "function f() {}\n",
            "function f() {}",
            "'use strict';\n\nfunction f() {}\n",
            "class C {\n  a() {}\n  b() {}\n}\n",
            "namespace Foo {\n  export const x = 1;\n}\n",
            "declare module 'foo' {\n  export function f(): void;\n}\n",
            "export default class {\n  m() {}\n}\n",
            "function f(a: number): void;\nfunction f(a: string): void;\nfunction f(a: any) {}\n",
            "describe('a', () => {});\ncreateRoot(x).render(y);\n",
            "function f() {}\r\n\r\n",
            "function f() {}\n\n\n",
            "  \t\nfunction f() {}\n\t\n",
            "import a from 'a'; function f() {}\n",
            "export declare function f(): void;\n",
            "export default foo;\nfunction g() {}\n",
            "(() => {})();\n",
            "describe.only('x', () => {});\n",
            "await main();\n",
            "class C {\n  m(a: number): void;\n  m(a: string): void;\n  m(a: any) {}\n}\n",
            "const { [k]: v } = x;\n",
            "export import A = B.C;\nfunction f() {}\n",
        ] {
            let d = decls(src);
            assert_partitions(&d, line_count(src));
        }
    }

    // --- Opus review follow-ups (g1-g9) ---

    #[test]
    fn export_declare_function_class_const_are_units_not_header_only() {
        let src = "export declare function f(): void;\nexport declare class C {\n  m(): void;\n}\nexport declare const x: number;\nexport declare abstract class A {\n  m(): void;\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "func:f").kind, DeclKind::Func);
        assert_eq!(find(&d, "class:C").kind, DeclKind::Class);
        assert_eq!(find(&d, "const:x").kind, DeclKind::Const);
        assert_eq!(find(&d, "class:A").kind, DeclKind::Class);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn export_declare_global_and_module_still_work_through_the_shared_helper() {
        let a = decls("declare global {\n  interface Window {}\n}\n");
        assert_eq!(find(&a, "namespace:global").kind, DeclKind::Namespace);
        let b = decls("declare module 'foo' {\n  export function f(): void;\n}\n");
        assert_eq!(find(&b, "namespace:foo").kind, DeclKind::Namespace);
    }

    #[test]
    fn import_on_the_same_line_as_the_first_unit_rides_along() {
        let src = "import a from 'a'; function f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "header"), "{d:#?}");
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 1);
        assert_eq!(f.end_line, line_count(src));
    }

    #[test]
    fn multiple_imports_where_only_the_last_shares_the_units_line() {
        let src = "import a from 'a';\nimport b from 'b'; function f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 1, "import a keeps its own header line");
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 2, "import b rides along with f");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn iife_call_statement() {
        let a = decls("(() => {})();\n");
        let s = find(&a, "stmt:iife");
        assert_eq!(s.name, "iife");
        let b = decls("(function () {})();\n");
        assert_eq!(find(&b, "stmt:iife").kind, DeclKind::Stmt);
    }

    #[test]
    fn stmt_key_strips_whitespace_from_a_multiline_callee() {
        let d = decls("focusManager\n  .setEventListener(fn);\n");
        let s = find(&d, "stmt:focusManager.setEventListener");
        assert_eq!(s.name, "focusManager.setEventListener");
    }

    #[test]
    fn stmt_key_strips_test_modifier_suffix_but_name_keeps_it() {
        let d = decls("describe.only('x', () => {});\n");
        let s = find(&d, "stmt:describe:x");
        assert_eq!(s.name, "describe.only 'x'");

        let d2 = decls("it.skip('y', () => {});\n");
        assert_eq!(find(&d2, "stmt:it:y").name, "it.skip 'y'");
    }

    #[test]
    fn await_call_statement_unwraps_to_the_call() {
        let d = decls("await main();\n");
        let s = find(&d, "stmt:main");
        assert_eq!(s.name, "main");
    }

    #[test]
    fn void_call_statement_is_not_unwrapped() {
        let src = "void main();\nfunction f() {}\n";
        let d = decls(src);
        assert!(
            d.iter().all(|x| !x.key.starts_with("stmt:")),
            "void is left alone, not turned into a Stmt unit: {d:#?}"
        );
    }

    #[test]
    fn class_overload_signatures_and_implementation_merge_into_one_method_unit() {
        let src = "class C {\n  m(a: number): void;\n  m(a: string): void;\n  m(a: any) {}\n}\n";
        let d = decls(src);
        let ms: Vec<_> = d
            .iter()
            .filter(|x| x.key.starts_with("method:C.m"))
            .collect();
        assert_eq!(ms.len(), 1, "{d:#?}");
        assert_eq!(ms[0].start_line, 2);
        // The merged unit is still the *last* method, so it must own the
        // closing `}` (line 5), not just its own last signature's line.
        assert_eq!(ms[0].end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn declare_class_bodyless_methods_are_units() {
        let src = "declare class C {\n  m(): void;\n  n(): void;\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "method:C.m").kind, DeclKind::Method);
        assert_eq!(find(&d, "method:C.n").kind, DeclKind::Method);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn getter_and_setter_of_the_same_name_never_merge() {
        let src = "class C {\n  get x(): number { return 1; }\n  set x(v: number) {}\n}\n";
        let d = decls(src);
        assert!(d.iter().any(|x| x.key == "method:C.get x"));
        assert!(d.iter().any(|x| x.key == "method:C.set x"));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn export_default_bare_identifier_or_member_expression_is_not_a_unit() {
        let a = decls("export default foo;\nfunction g() {}\n");
        assert!(a.iter().all(|x| x.key != "default"), "{a:#?}");
        assert_eq!(find(&a, "func:g").start_line, 1);

        let b = decls("export default foo.bar;\nfunction g() {}\n");
        assert!(b.iter().all(|x| x.key != "default"), "{b:#?}");
    }

    #[test]
    fn export_default_wrapped_identifier_is_still_not_a_unit() {
        let a = decls("export default (foo);\nfunction g() {}\n");
        assert!(a.iter().all(|x| x.key != "default"));
        let b = decls("export default foo as Bar;\nfunction g() {}\n");
        assert!(b.iter().all(|x| x.key != "default"));
    }

    #[test]
    fn export_default_call_result_is_still_a_unit() {
        let d = decls("export default connect(mapState)(App);\n");
        let def = find(&d, "default");
        assert_eq!(def.kind, DeclKind::Const);
    }

    #[test]
    fn destructuring_skips_computed_property_name_and_uses_the_value() {
        let d = decls("const { [k]: v } = x;\n");
        assert_eq!(find(&d, "const:v").name, "v");
    }

    #[test]
    fn destructuring_renamed_binding_uses_the_value_not_the_key() {
        let d = decls("const { a: renamed } = x;\n");
        assert_eq!(find(&d, "const:renamed").name, "renamed");
    }

    #[test]
    fn wrapped_arrow_value_is_still_func() {
        let a = decls("const f = (() => {});\n");
        assert_eq!(find(&a, "func:f").kind, DeclKind::Func);
        let b = decls("const f = (() => {}) as Foo;\n");
        assert_eq!(find(&b, "func:f").kind, DeclKind::Func);
        let c = decls("const f = (() => {}) satisfies Foo;\n");
        assert_eq!(find(&c, "func:f").kind, DeclKind::Func);
    }

    #[test]
    fn call_wrapping_an_arrow_stays_const_not_func() {
        let d = decls("const f = useCallback(() => {});\n");
        assert_eq!(find(&d, "const:f").kind, DeclKind::Const);
    }

    #[test]
    fn export_import_alias_is_header_ish() {
        let src = "export import A = B.C;\nfunction f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 1);
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 2);
        assert_partitions(&d, line_count(src));

        // Same classification applies after the first unit too: it rides
        // along into whatever follows, same as a late `import_statement`.
        let late = "function f() {}\n\nexport import A = B.C;\nfunction g() {}\n";
        let d2 = decls(late);
        assert!(d2.iter().all(|x| x.key != "header"), "{d2:#?}");
        assert_eq!(find(&d2, "func:g").start_line, 3);
    }

    #[test]
    fn declare_module_name_span_points_at_the_string_fragment() {
        let src = "declare module 'foo' {\n  export function f(): void;\n}\n";
        let d = decls(src);
        let ns = find(&d, "namespace:foo");
        let span = ns.name_span.expect("name_span");
        let line = "declare module 'foo' {";
        let start = line.find("foo").unwrap();
        assert_eq!(span.line, 1);
        assert_eq!(span.start_char, start, "span excludes the quotes");
        assert_eq!(span.end_char, start + "foo".chars().count());
    }

    #[test]
    fn declare_module_empty_string_name_span_falls_back_to_the_string_node() {
        let src = "declare module '' {\n}\n";
        let d = decls(src);
        let ns = find(&d, "namespace:");
        // No `string_fragment` child exists for an empty string; the span
        // must still be `Some`, covering the (empty-content) quotes.
        assert!(ns.name_span.is_some());
    }

    // --- JavaScript (tree-sitter-javascript grammar, shared rules) ---

    #[test]
    fn javascript_extensions_use_the_javascript_grammar() {
        for path in ["main.js", "App.jsx", "main.mjs", "main.cjs"] {
            let Outline::Decls(d) = outline(path, b"function f() {}\nconst x = 1;\n") else {
                panic!("{path} should parse");
            };
            assert_eq!(find(&d, "func:f").start_line, 1, "{path}");
            assert_eq!(find(&d, "const:x").start_line, 2, "{path}");
        }
        assert!(matches!(
            outline("main.JS", b"function f() {}\n"),
            Outline::Unsupported
        ));
    }

    #[test]
    fn jsx_in_a_js_file_parses() {
        let d = js_decls("function App() { return <div/>; }\n");
        assert_eq!(find(&d, "func:App").start_line, 1);
    }

    #[test]
    fn sloppy_mode_js_may_use_interface_as_a_name() {
        // The TSX grammar rejects this; the JavaScript grammar must be used.
        let d = js_decls("var interface = 1;\nfunction f(interface) { return interface; }\n");
        assert_eq!(find(&d, "var:interface").start_line, 1);
        assert_eq!(find(&d, "func:f").start_line, 2);
    }

    #[test]
    fn describe_splits_in_javascript_too() {
        let src = "describe('a', () => {\n  it('b', () => {});\n  it('c', () => {});\n});\n";
        let d = js_decls(src);
        assert_eq!(find(&d, "stmt:describe:a").end_line, 1);
        assert_eq!(find(&d, "stmt:describe:a/it:b").start_line, 2);
        assert_eq!(find(&d, "stmt:describe:a/it:c").end_line, 4);
    }

    #[test]
    fn leading_requires_form_the_header() {
        let src = "'use strict';\nconst fs = require('fs');\nconst { join } = require('path');\nconst x = require('./x').y;\nvar a = require('a'), b = require('b').c.d;\n\nfunction f() {}\n";
        let d = js_decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 6);
        assert_eq!(find(&d, "func:f").start_line, 7);
        assert_eq!(d.len(), 2, "{d:#?}");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn require_mixed_with_other_values_stays_a_const() {
        let src = "const a = require('a'), b = 1;\nconst c = require(name);\nconst e = require('e', 1);\nconst g = require('g')();\nfunction f() {}\n";
        let d = js_decls(src);
        assert!(d.iter().all(|x| x.key != "header"), "{d:#?}");
        for key in ["const:a", "const:c", "const:e", "const:g"] {
            find(&d, key);
        }
    }

    #[test]
    fn require_after_the_first_unit_is_a_const() {
        let src = "const fs = require('fs');\nfunction f() {}\nconst path = require('path');\n";
        let d = js_decls(src);
        assert_eq!(find(&d, "header").end_line, 1);
        assert_eq!(find(&d, "func:f").start_line, 2);
        assert_eq!(find(&d, "const:path").start_line, 3);
    }

    #[test]
    fn a_file_of_only_requires_is_one_header() {
        let src = "const a = require('a');\nconst b = require('b');\n";
        let d = js_decls(src);
        assert_eq!(d.len(), 1, "{d:#?}");
        assert_eq!(d[0].key, "header");
    }

    #[test]
    fn exported_require_stays_a_unit() {
        let d = decls("export const a = require('a');\nfunction f() {}\n");
        assert!(d.iter().all(|x| x.key != "header"), "{d:#?}");
        find(&d, "const:a");
    }

    #[test]
    fn member_assignments_are_assign_units() {
        let src = "exports.double = function (n) {\n  return n * 2;\n};\n\nmodule.exports = {\n  a: 1,\n};\nmodule.exports.x = 1;\nFoo.prototype.bar = function () {};\nwindow\n  .x = 2;\n";
        let d = js_decls(src);
        let a = find(&d, "assign:exports.double");
        assert_eq!(a.kind, DeclKind::Stmt);
        assert_eq!(a.name, "exports.double");
        assert_eq!((a.start_line, a.end_line), (1, 4));
        assert_eq!(find(&d, "assign:module.exports").kind, DeclKind::Stmt);
        find(&d, "assign:module.exports.x");
        assert_eq!(find(&d, "assign:Foo.prototype.bar").kind, DeclKind::Stmt);
        let w = find(&d, "assign:window.x");
        assert_eq!(w.name, "window.x", "whitespace is normalized");
        assert_eq!(w.name_span, None, "a multi-line name has no span");
        let e = find(&d, "assign:exports.double");
        assert_eq!(
            e.name_span.map(|s| (s.line, s.start_char, s.end_char)),
            Some((1, 0, 14))
        );
        assert!(d.iter().all(|x| x.kind != DeclKind::Func), "{d:#?}");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn non_member_assignments_are_not_units() {
        let src =
            "x = 1;\na[b] = 1;\na.b[c].d = 1;\nthis.x = 1;\nexports.n += 1;\nfunction f() {}\n";
        let d = js_decls(src);
        assert_eq!(d.len(), 1, "{d:#?}");
        assert_eq!(d[0].key, "func:f");
    }

    #[test]
    fn chained_assignment_uses_the_outermost_left_side() {
        let d = js_decls("exports.a = module.exports.b = 1;\n");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].key, "assign:exports.a");
    }

    #[test]
    fn a_call_on_the_same_member_does_not_collide_with_its_assignment() {
        let d = js_decls("exports.x = 1;\nexports.x(1);\n");
        assert_eq!(find(&d, "assign:exports.x").start_line, 1);
        assert_eq!(find(&d, "stmt:exports.x").start_line, 2);
    }

    #[test]
    fn js_class_fields_belong_to_the_head() {
        let src = "class A {\n  x = 1;\n  static y = 2;\n  #p = 3;\n  m() {}\n  n() {}\n}\n";
        let d = js_decls(src);
        let head = find(&d, "class:A");
        assert_eq!((head.start_line, head.end_line), (1, 4));
        assert_eq!(find(&d, "method:A.m").start_line, 5);
        assert_eq!(find(&d, "method:A.n").end_line, 7);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn optional_chain_assignment_is_not_a_unit() {
        let d = js_decls("a?.b = 1;\na?.b.c = 1;\na.b?.c = 1;\nfunction f() {}\n");
        assert_eq!(d.len(), 1, "{d:#?}");
    }

    #[test]
    fn require_statements_are_header_before_the_first_unit() {
        let src = "'use strict';\nrequire('dotenv').config();\nconst express = require('express');\nconst app = express();\n";
        let d = js_decls(src);
        assert_eq!(find(&d, "header").end_line, 3);
        assert_eq!(find(&d, "const:app").start_line, 4);
        let d = js_decls("require('./polyfill');\nfunction f() {}\n");
        assert_eq!(find(&d, "header").end_line, 1);
        let d = js_decls("function f() {}\nrequire('./polyfill');\nrequire('a').b();\n");
        assert!(d.iter().all(|x| x.key != "header"), "{d:#?}");
        find(&d, "stmt:require:./polyfill");
        find(&d, "stmt:require");
    }

    #[test]
    fn await_is_transparent_for_a_require_statement() {
        let d = js_decls("await require('a');\nfunction f() {}\n");
        assert_eq!(find(&d, "header").end_line, 1);
        assert_eq!(find(&d, "func:f").start_line, 2);
    }

    #[test]
    fn imports_and_requires_mix_in_the_header() {
        let src = "import a from 'a';\nconst b = require('b');\nfunction f() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 2);
        let src = "const b = require('b');\nimport a from 'a';\nfunction f() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 2);
        assert_eq!(find(&d, "func:f").start_line, 3);
    }

    #[test]
    fn non_unit_statement_between_requires_keeps_them_header() {
        let src = "const a = require('a');\nif (x) {}\nconst b = require('b');\nfunction f() {}\n";
        let d = js_decls(src);
        assert_eq!(find(&d, "header").end_line, 3);
        assert_eq!(find(&d, "func:f").start_line, 4);
    }

    #[test]
    fn require_sharing_a_line_with_the_first_unit_is_clamped() {
        let d = js_decls("const a = require('a'); function f() {}\n");
        assert!(d.iter().all(|x| x.key != "header"), "{d:#?}");
        assert_eq!(find(&d, "func:f").start_line, 1);
    }

    #[test]
    fn require_right_after_a_hashbang_is_header() {
        let src = "#!/usr/bin/env node\nconst a = require('a');\nfunction f() {}\n";
        let d = js_decls(src);
        assert_eq!(find(&d, "header").end_line, 2);
    }

    #[test]
    fn odd_assignment_left_sides_are_not_units() {
        let d = js_decls(
            "(a.b) = 1;\nimport.meta.x = 1;\nexports.x = 1, exports.y = 2;\nclass C extends B { m() { super.x = 1; } }\n",
        );
        assert!(d.iter().all(|x| !x.key.starts_with("assign:")), "{d:#?}");
    }

    #[test]
    fn commonjs_rules_apply_to_typescript_too() {
        let src = "const fs = require('fs');\nexports.f = () => 1;\nmodule.exports = {};\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 1);
        assert_eq!(find(&d, "assign:exports.f").start_line, 2);
        find(&d, "assign:module.exports");
        let t = tsx_decls("const fs = require('fs');\nFoo.prototype.bar = 1;\n");
        assert_eq!(find(&t, "header").end_line, 1);
        find(&t, "assign:Foo.prototype.bar");
    }
}
