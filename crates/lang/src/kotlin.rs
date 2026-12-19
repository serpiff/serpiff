//! Kotlin declaration extraction via `tree-sitter-kotlin-ng`, Issue #245.
//!
//! `.kt` and `.kts` (case-sensitive, like every other extension check in
//! this crate — see [`crate::language_for`]) share the *same* grammar
//! ([`tree_sitter_kotlin_ng::LANGUAGE`]; `source_file`'s own production
//! already allows arbitrary top-level statements, which is how a `.kts`
//! script's imperative body parses at all) and almost all the same
//! classification rules; [`KotlinScriptLanguage`] differs from
//! [`KotlinLanguage`] only in which top-level nodes it additionally
//! classifies as `Stmt` — see "`.kts` statements" below.
//!
//! ## Tree shape
//!
//! This grammar declares `declaration`/`statement`/`expression`/... as
//! tree-sitter `supertypes` — a plain `choice` of already-named
//! alternatives — so tree-sitter elides the wrapper node from the actual
//! parse tree: `class Foo {}` at the top of a file appears directly as a
//! `class_declaration` child of `source_file`, never wrapped in an
//! intervening `declaration`/`statement` node. This module's node-kind
//! `match`es rely on that elision throughout.
//!
//! `source_file`'s own grammar production is `optional(shebang),
//! repeat(file_annotation), optional(package_header), repeat(import),
//! repeat(statement)` — imports can only ever appear consecutively right
//! after the package clause, never interleaved with declarations the way
//! Rust's `use` can reappear anywhere — so, unlike [`rust`](crate::rust),
//! there is no "late import becomes its own unit" case to handle here: a
//! `.kt`/`.kts` file has no `import`-shaped [`DeclKind`] unit at all (see
//! docs/design.md §4's key-principles table, which has no Kotlin cell in
//! the "namespace" row and no Kotlin row for imports either).
//!
//! Modifiers (`private`, `data`, `@Annotation`, ...) are parsed as a
//! `modifiers` child *inside* the declaration node they modify (`optional
//! ($.modifiers)` is the first thing every declaration rule matches) —
//! unlike Rust's `#[...]`/TypeScript's decorators, which are separate
//! preceding sibling nodes. A declaration's own `start_line` therefore
//! already covers its modifiers/annotations for free; no boundary-rule
//! special-casing is needed for them the way Rust's "header-ish" attribute
//! handling needs. A `line_comment`/`block_comment` (KDoc included) is,
//! however, still a separate sibling — extras can appear anywhere — so it
//! still needs the same "rides forward to the next declaration" treatment
//! every other language gives a leading comment (see "Header" below).
//!
//! ## Header
//!
//! Header-ish node kinds — the ones searched, exactly like
//! [`typescript`](crate::typescript)/[`rust`](crate::rust), for the *last*
//! one before the file's first real unit, to find where the header ends —
//! are `package_header`, `import`, `file_annotation` (`@file:JvmName(...)`),
//! and `shebang` (a `.kts` executable's `#!` line; not in docs/design.md's
//! own table, but the natural extension of "content that must precede
//! everything else" the same way a Go build tag is — noted here as a
//! decision beyond the spec). A comment (`line_comment`/`block_comment`,
//! KDoc included) is deliberately **not** header-ish here, same as
//! [`rust`](crate::rust)/[`typescript`](crate::typescript): docs/design.md
//! §4's "KDoc/annotations attach to the following declaration" rule for
//! this language applies uniformly, everywhere, including the very first
//! declaration in the file — a comment right after the last import, with
//! nothing else between it and the first declaration, rides forward onto
//! that declaration rather than getting swallowed into the header.
//!
//! A leading license/file comment written *before* `package` still ends up
//! inside the header whenever the file actually has one (a `package`/
//! `import`/`@file:` line further down) — not because the comment itself is
//! header-ish, but simply because the header always starts at line 1
//! regardless: [`decls_for`]'s `header_end_candidate` search finds
//! `package_header`/`import`/`file_annotation` the same way it would if the
//! comment weren't there at all, and the header's line range then spans
//! from line 1 up through that candidate (plus any trailing blank run),
//! which already covers the leading comment. A file with **no**
//! `package`/`import`/`file_annotation`/`shebang` at all (a bare `.kts`
//! script, or a `.kt` file some other tool generated) has no header-ish
//! candidate either, so a leading comment there is left exactly where the
//! shared `header_end_candidate: None` case
//! ([`partition::build_decls`]) puts it: with nothing to bound the header
//! against but its own leading blank-line run, a comment on line 1 (never
//! blank) means no header decl is emitted at all, and the comment becomes
//! part of the first declaration's own unit — same as
//! [`typescript`](crate::typescript)'s equivalent case.
//!
//! ## Top-level units
//!
//! | grammar node | unit |
//! |---|---|
//! | `function_declaration` | `Func` (`classify_function`) |
//! | `class_declaration` (interface form) | a single `Interface` unit, kept whole — see "Interfaces" |
//! | `class_declaration` (class form) | `Class` head + members — see "Class and object bodies" |
//! | `object_declaration` | `Class` head + members, key `object:O` — see "Class and object bodies" |
//! | `property_declaration` | `Const` (`val`) / `Var` (`var`) (`classify_property`) |
//! | `type_alias` | `Type` (`classify_type_alias`) |
//! | `call_expression` (`.kts` only) | `Stmt` — see "`.kts` statements" |
//!
//! Anything else (an `assignment`, a bare non-call `expression`, an
//! `if`/`for`/`while`/`do_while` statement, or — in a plain `.kt` file,
//! where none of this is even valid syntax to begin with — a stray
//! `call_expression`) is Skip: never header-ish, never a unit, rides
//! forward into whatever follows, same as an unrecognized top-level
//! statement in every other language this crate supports.
//!
//! A `class`/`interface` keyword choice, and a `var`/`val` keyword choice,
//! are unnamed tokens (not grammar fields) — found via [`find_child_kind`]
//! rather than [`field`]. `type_alias`'s own name field is confusingly
//! called `type` in this grammar (not `name`); `classify_type_alias` reads
//! it via `field(node, "type")` accordingly.
//!
//! Every modifier — `private`/`internal`/`inline`/`suspend`/`data`/
//! `sealed`/`open`/`override`/`operator`/`infix`/`external`/`expect`/
//! `actual`/`const`/... — and every annotation never affects a key: none of
//! them are ever inspected by this module (see the table above: only the
//! bare `class`/`interface`/`var`/`val` keyword tokens and the field/child
//! lookups above ever matter for classification). A `const val` and a bare
//! `val` are therefore indistinguishable here, and deliberately so — both
//! are `Const`, per docs/design.md §4's own table (only `var` is `Var`).
//!
//! ## Extension functions/properties
//!
//! A receiver type (`fun String.f()`, `val String.x: Int`) is, in this
//! grammar, an unnamed-field positional child sitting immediately before
//! the `name`/`variable_declaration` node — not a `field()`-addressable
//! child the way `name` is. [`receiver_type_before`] finds it generically:
//! the named child immediately preceding the marker node (the `name` field
//! for a function, the `variable_declaration` node for a property), if
//! *that* child's kind is one of the grammar's `type` alternatives
//! (`user_type`, `nullable_type`, `function_type`, `non_nullable_type`,
//! `parenthesized_type` — `dynamic` is a bare keyword token, never a named
//! node, and not handled here: an extension receiver of `dynamic` is a
//! JS-interop-only construct with no realistic presence in reviewable
//! source). When found, its text — normalized via [`normalize_type_text`]
//! (whitespace-collapsed, then punctuation-tightened so `Map<String, Int>`
//! and `Map<String,Int>` key the same) — becomes the `String.` prefix on
//! the unit's `name`/`key` (`func:String.f`, `const:String.x`), same for a
//! method inside a top-level class/object (`method:C.String.ext` — review
//! fix b1: a nested extension function/method's receiver is folded in the
//! same way a top-level one's is, right after the owning type's own name).
//!
//! ## Class and object bodies
//!
//! A top-level `class` (not `interface` — see "Interfaces") or `object`
//! splits into a head unit (`Class`) plus one unit per direct
//! `class_body`/`enum_class_body` member that's a `function_declaration`
//! (`Method`) or a nested `class_declaration`/`object_declaration`/
//! `companion_object` (a single opaque unit each — see "Nesting is one
//! level deep") — [`build_type_units`], the same head-plus-members shape
//! [`typescript`](crate::typescript)'s class split and
//! [`rust`](crate::rust)'s impl split use: the head ends at the last
//! `property_declaration`/`anonymous_initializer`/`enum_entry` member
//! before the first such unit-producing member (or the body's opening `{`
//! if there is none — or the whole node, if there's no body at all: a
//! bodyless `value class V(val x: Int)`), and the *last* member owns the
//! type's own closing `}`. A `secondary_constructor` or a nested
//! `type_alias` inside the body is treated the same as a property for this
//! purpose — rides forward into whichever unit follows — since
//! docs/design.md §4 only calls out properties/`init`/enum entries as
//! head-extending and doesn't address these two shapes at all; this is a
//! decision beyond the spec, made for internal consistency (everything
//! that isn't itself a documented unit rides forward the same way,
//! everywhere else in this crate) rather than inventing a new key shape for
//! either.
//!
//! `enum_class_body` (used when the `class` has the `enum` modifier) is
//! handled by the exact same logic as `class_body`: its `enum_entry`
//! children before the first real member fold into the head next to any
//! properties/`init` (`enum class Color { RED, GREEN; fun hex() = ... }`);
//! `enum`, like every other class modifier, never changes the unit's own
//! `kind` (still `Class`, per docs/design.md §4's table — there is no
//! separate "enum" `DeclKind`).
//!
//! ## Interfaces
//!
//! `interface`/`fun interface` share `class_declaration`'s own node kind
//! with `class` — the grammar spells the choice as a bare `class`/
//! `interface` keyword token, found via
//! `find_child_kind(node, "interface")` — but, per docs/design.md §4,
//! **never** split into head-plus-methods the way a `class` is: kept
//! whole, one `Interface` unit, exactly [`rust`](crate::rust)'s treatment
//! of a `trait_item` (most of an interface's own members are signatures
//! anyway).
//!
//! ## Nesting is one level deep
//!
//! A `class`/`object`/`interface`/`companion object` declared directly
//! inside a top-level class/object's body is **one opaque unit**, full
//! stop — its own internal members are never inspected, so a method inside
//! a nested class is not itself a `Method` unit the way a top-level class's
//! own method is. `name`/`key` are `Outer.Inner` / `class:Outer.Inner`
//! (nested class), `Outer.Inner` / `interface:Outer.Inner` (nested
//! interface), `Outer.Inner` / `object:Outer.Inner` (nested object), or
//! `Outer.Companion` / `object:Outer.Companion` (an unnamed
//! `companion object`; a *named* one, `companion object Named { ... }`,
//! uses that name instead — `Outer.Named` / `object:Outer.Named` — a
//! decision beyond the spec, which only documents the unnamed case, but the
//! natural generalization: the given name is what Kotlin code actually
//! refers to the companion by). This one-level cutoff mirrors why
//! [`typescript`](crate::typescript) only ever splits a nested `describe`
//! one level deep: past that, the outline tree shows members with no
//! indentation, so splitting a doubly-nested type would make it unreadable
//! which outer type a given member belongs to.
//!
//! ## `.kts` statements
//!
//! [`KotlinScriptLanguage`] additionally classifies two top-level node
//! shapes as a `Stmt` unit — a plain `call_expression`
//! ([`classify_kts_stmt`]) and the generic-call-with-trailing-lambda
//! misparse below ([`classify_kts_generic_call`]) — the only behavioral
//! difference from [`KotlinLanguage`] (docs/design.md §4: this is
//! `.kts`-only — neither shape is even valid `.kt` syntax, though this
//! permissive grammar parses both without error regardless of extension;
//! when `KotlinLanguage` sees either anyway, it's Skip, never a unit,
//! never a [`ParseError`] — one stray statement shouldn't degrade a whole
//! file's outline).
//!
//! The callee name/key is found by [`kt_callee_name`], drilling through a
//! chain of `call_expression`/`navigation_expression` nodes to the
//! innermost identifier — the same "most inner callee" rule
//! [`typescript`](crate::typescript)'s `callee_name` uses for a chained
//! call (`createRoot(x).render(...)` keys as `stmt:createRoot`) — with all
//! whitespace stripped ([`strip_ws`]) so a callee written across lines
//! keys the same as one on a single line.
//!
//! The "first argument" used for `name`/`key` (a string literal only —
//! trailing lambda arguments are never counted, per docs/design.md §4) is
//! *not* simply `node`'s own `value_arguments` field the way
//! [`typescript`](crate::typescript)'s `classify_call_stmt` reads it from
//! its own `call` parameter: `tasks.register("x") { ... }` parses as an
//! *outer* `call_expression` (head = the inner `tasks.register("x")` call,
//! plus a trailing `annotated_lambda`) wrapping an *inner* one that alone
//! carries `value_arguments`. [`kt_value_arguments`] instead checks
//! `node`'s own `value_arguments` first and, only if that's absent, drills
//! down through `node`'s own head — through a `call_expression` head
//! directly, or (review fix b3) through a `navigation_expression` head's
//! own object when THAT's a `call_expression` — exactly mirroring
//! [`kt_callee_name`]'s own drilling, so a chained call like
//! `tasks.named("x").configure { ... }` keys on the innermost call's own
//! `"x"` too (`stmt:tasks.named:x`), not just a directly-nested one
//! (`tasks.register("x") { ... }` → `stmt:tasks.register:x`, matching
//! docs/design.md §4's own example).
//!
//! [`kt_string_literal_content`] accepts both a plain `string_literal` and
//! a triple-quoted `multiline_string_literal` (review fix b3 — Kotlin's raw
//! strings are still just string literals for this purpose; the grammar
//! aliases a raw string's own content nodes to the same `string_content`
//! kind a regular string uses, so no separate extraction is needed). A
//! string literal argument containing Kotlin string-template interpolation
//! (`"$x"`/`"${x}"`) has no fixed content to key on either way, so it's
//! treated the same as a non-literal argument (`None`), the same way
//! [`typescript`](crate::typescript)'s own `string_literal_content` treats
//! a template literal with a `${...}` substitution.
//!
//! When there's no string-literal first argument to key on,
//! [`classify_kts_stmt`] instead folds a real `type_arguments` field into
//! the key when the call has one (review fix c1) — `foo<A>(1) { ... }`
//! keys as `stmt:foo<A>` (a non-string first argument, `1`, is simply
//! ignored, the same as having none at all), and `tasks.withType<Map<A,
//! B>> { ... }` (a nested generic argument, parsed correctly by this
//! grammar even with no parenthesized arguments at all — see "Generic call
//! with a trailing lambda" below for the narrower case that ISN'T parsed
//! correctly) keys as `stmt:tasks.withType<Map<A,B>>`, with the type
//! argument's own text normalized the same way a receiver type's is
//! ([`normalize_type_text`], review fix b2). [`kt_type_arguments`] finds
//! this field with the exact same drilling [`kt_value_arguments`] uses.
//!
//! ### Generic call with a trailing lambda (upstream grammar bug, review m2/m3/c1)
//!
//! `tasks.withType<Test> { ... }` / `configure<X> { ... }` — a call whose
//! only "arguments" are a single simple (non-nested) type argument and a
//! trailing lambda, with no parenthesized value arguments at all — is a
//! known tree-sitter-kotlin-ng parsing bug
//! (tree-sitter-grammars/tree-sitter-kotlin#10, #12 on GitHub; see also
//! docs/design.md §4 Kotlin's own note): the grammar reads the `<`/`>`
//! as relational operators instead of a type-argument list, producing
//! `binary_expression(binary_expression(callee < T) > lambda_literal)`
//! with no error node at all (so this can't be detected as a
//! [`ParseError`] the way a real syntax error would be — it has to be
//! recognized by shape). [`classify_kts_generic_call`] recognizes exactly
//! that shape and treats it as the call it's meant to be: `key` becomes
//! `stmt:<callee><T>` (e.g. `stmt:tasks.withType<Test>`,
//! `stmt:configure<JavaPluginExtension>`) — deliberately the exact same
//! key shape [`classify_kts_stmt`]'s own `type_arguments` handling above
//! produces for an equivalent call this grammar DOES parse correctly
//! (review fix c1), so a future grammar fix for this bug — making
//! `tasks.withType<Test> { ... }` parse as an ordinary `call_expression`
//! too — wouldn't silently change this key. This is narrow by construction
//! (the outer operator must be exactly `>` with a `lambda_literal` on its
//! right, and the inner one exactly `<`), so a genuine numeric comparison
//! chain — which could never plausibly end in a bare lambda literal as its
//! right-hand side anyway — is never misdetected as a call.
//!
//! ## Overloads and same-line packing
//!
//! Unlike [`typescript`](crate::typescript), overloaded functions are
//! **never merged** — docs/design.md §4 is explicit that each is its own
//! unit, with a key collision resolved the ordinary
//! [`crate::dedupe_keys`] way (`func:f`, `func:f#2`, ...), the same as Go.
//! [`merge_same_line`] (shared with
//! [`typescript`](crate::typescript)/[`rust`](crate::rust)) still runs, as
//! a defensive measure: nothing in this grammar or in docs/design.md rules
//! out two declarations packed onto one source line (Kotlin's automatic
//! semicolon insertion allows it), and
//! [`partition::build_decls`] hard-errors on two units whose ranges
//! collide, so this still needs to fold such a pair into one unit exactly
//! like the other two grammars do.
//!
//! ## Multi-variable top-level property
//!
//! docs/design.md §4 states top-level destructuring (`val (a, b) = ...`)
//! "can't happen" in real Kotlin — true of a `.kt` file, but not of a
//! `.kts` script, whose top level behaves like a function body (the same
//! reason a bare top-level call is valid there at all — see "`.kts`
//! statements" above): `val (a, b) = Pair(1, 2)` at a script's top level is
//! ordinary, legal Kotlin. Review fix b4: rather than special-case by
//! extension (`classify_property` has no `is_kts` parameter, and adding
//! one just for this felt like more machinery than the case deserves),
//! `classify_item` routes ANY top-level `property_declaration` without a
//! `variable_declaration` child (i.e. one with `multi_variable_declaration`
//! instead) to `Skip` for both `.kt` and `.kts` — never a unit, rides
//! forward, never a [`ParseError`] — consistent with this crate's general
//! "a shape no table row covers doesn't degrade the whole file" philosophy.
//! [`classify_property`] itself is therefore only ever called once that
//! check has already passed; its own `find_child_kind(...).ok_or(ParseError)`
//! is unreachable in practice, kept only as a defensive invariant check.
//!
//! ## Syntax errors
//!
//! Same as every other language here: a root `ERROR`/`MISSING` node
//! degrades the whole file to [`ParseError`] ([`decls_for`]).
use std::cell::RefCell;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, SameLineUnit, UnitSpec, clamp_header_end, end_line, field, find_child_kind,
    maybe_span, merge_same_line, start_line, text,
};
use crate::{Decl, DeclKind, NameSpan, ParseError};

thread_local! {
    /// `tree_sitter::Parser` is not `Send`, so each thread gets its own,
    /// built once and reused rather than reconstructed per call (see
    /// [`go::PARSER`](crate::go)). `.kt` and `.kts` share this one grammar
    /// — see this module's doc.
    static PARSER: RefCell<Parser> = RefCell::new(new_parser());
}

fn new_parser() -> Parser {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_kotlin_ng::LANGUAGE.into())
        .expect("tree-sitter-kotlin-ng grammar failed to load");
    parser
}

/// Rules for [`member_span`](crate::member_span): member declaration kinds
/// and the kinds the ancestor walk must not climb out of.
const MEMBERS: crate::member::MemberTable = crate::member::MemberTable {
    kinds: &[
        "property_declaration",
        "function_declaration",
        "class_parameter",
        "secondary_constructor",
        "enum_entry",
        "class_declaration",
        "object_declaration",
        "companion_object",
        "type_alias",
    ],
    stops: &[
        "function_value_parameters",
        "anonymous_initializer",
        "setter",
        "function_body",
        "lambda_literal",
        "type_parameters",
    ],
    tolerate_errors: None,
    anchor: crate::member::same_node,
    stop_edge: crate::member::no_stop_edge,
};

/// Rules for [`type_span`](crate::type_span): the type declaration kinds.
/// A `companion object` without a name has no name node, so only a named one
/// (`companion object Named`) can be peeked at.
const TYPES: crate::type_decl::TypeTable = crate::type_decl::TypeTable {
    kinds: &[
        "class_declaration",
        "object_declaration",
        "companion_object",
    ],
    name: crate::type_decl::name_field,
    tolerate_errors: None,
    end_line: crate::partition::end_line,
};

/// The identifier that names the call `node` makes, if it is one this
/// language reads (docs/design.md §72, "Kotlin の拾う呼び出し"): a
/// `call_expression` whose callee is an identifier or a `.` / `?.` member
/// access, an infix call's middle identifier, and a superclass constructor
/// call in a delegation specifier, and the generic calls the grammar reads as
/// comparisons (`foo<T>(x)`, `foo<T> { }`). `::` references, annotations, enum entries,
/// `this(..)` / `super(..)` delegation, and callees that are not names
/// (parenthesized, lambda, index, call) are not named. Comments between
/// the parts are skipped. Never recurses.
fn kt_call_name(node: Node) -> Option<Node> {
    match node.kind() {
        "call_expression" => callee_name(non_extra_named(node, 0)?),
        // `foo<T>(x)` and `foo<T> { }`: the grammar reads a generic call with
        // one type argument and one parenthesized argument (or only a
        // trailing lambda) as `(foo < T) > (x)`, the same shape
        // `classify_kts_generic_call` reads for `.kts`.
        "binary_expression" => {
            let right = field(node, "right")?;
            if field(node, "operator")?.kind() != ">"
                || !matches!(right.kind(), "parenthesized_expression" | "lambda_literal")
            {
                return None;
            }
            let inner = field(node, "left").filter(|n| n.kind() == "binary_expression")?;
            if field(inner, "operator")?.kind() != "<" || !is_type_arg_name(field(inner, "right")?)
            {
                return None;
            }
            let mut callee = field(inner, "left")?;
            // `!foo<T>(1)`: the prefix operator binds to `foo` in this tree.
            if callee.kind() == "unary_expression"
                && callee
                    .child(0)
                    .is_some_and(|c| matches!(c.kind(), "!" | "-" | "+"))
            {
                callee = non_extra_named(callee, 0)?;
            }
            callee_name(callee)
        }
        "infix_expression" => non_extra_named(node, 1).filter(|n| n.kind() == "identifier"),
        "constructor_invocation" => {
            if node.parent()?.kind() != "delegation_specifier" {
                return None;
            }
            let ty = node.named_child(0).filter(|n| n.kind() == "user_type")?;
            let mut cursor = ty.walk();
            ty.named_children(&mut cursor)
                .filter(|n| n.kind() == "identifier")
                .last()
        }
        _ => None,
    }
}

/// Whether `node` can be the lone type argument of a generic call the grammar
/// read as a comparison: an identifier or a `.`-qualified name (`pkg.sub.T`).
/// Nested qualifiers are walked down their first child in a loop.
fn is_type_arg_name(node: Node) -> bool {
    let mut node = node;
    while node.kind() == "navigation_expression" {
        let count = node.child_count();
        let sep = (0..count)
            .rev()
            .filter_map(|i| node.child(i))
            .filter(|c| !c.is_extra())
            .nth(1);
        if !sep.is_some_and(|c| c.kind() == ".") {
            return false;
        }
        match non_extra_named(node, 0) {
            Some(first) => node = first,
            None => return false,
        }
    }
    node.kind() == "identifier"
}

/// The name in a call's callee expression: an identifier, or the last
/// identifier of a `.` / `?.` member access (comments skipped).
fn callee_name(callee: Node) -> Option<Node> {
    match callee.kind() {
        "identifier" => Some(callee),
        "navigation_expression" => {
            // The last two children that are not comments: the separator and
            // the name.
            let mut tail = (0..callee.child_count())
                .rev()
                .filter_map(|i| callee.child(i))
                .filter(|c| !c.is_extra());
            let last = tail.next()?;
            let sep = tail.next()?;
            if sep.is_named() || !matches!(sep.kind(), "." | "?.") {
                return None;
            }
            (last.kind() == "identifier").then_some(last)
        }
        _ => None,
    }
}

/// The `n`th named child of `node` that is not a comment (comments are named
/// extras that can sit between any two children).
fn non_extra_named(node: Node, n: usize) -> Option<Node> {
    (0..node.named_child_count() as u32)
        .filter_map(|i| node.named_child(i))
        .filter(|c| !c.is_extra())
        .nth(n)
}

/// [`crate::Language`] implementation for `.kt`, backed by
/// `tree-sitter-kotlin-ng`.
pub struct KotlinLanguage;

impl crate::Language for KotlinLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_kotlin_ng::LANGUAGE.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_for(src, false)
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
            kt_call_name,
        )
    }

    fn member_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        crate::member::find(&PARSER, &MEMBERS, src, line, character)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        crate::type_decl::find(&PARSER, &TYPES, src, line, character)
    }
}

/// [`crate::Language`] implementation for `.kts`, backed by the same
/// `tree-sitter-kotlin-ng` grammar as [`KotlinLanguage`] — see this
/// module's doc ("`.kts` statements") for the one rule that differs.
pub struct KotlinScriptLanguage;

impl crate::Language for KotlinScriptLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_kotlin_ng::LANGUAGE.into())
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
        decls_for(src, true)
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
            kt_call_name,
        )
    }

    fn member_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        KotlinLanguage.member_span(src, line, character)
    }

    fn type_span(&self, src: &[u8], line: u32, character: usize) -> Option<(u32, u32)> {
        KotlinLanguage.type_span(src, line, character)
    }
}

fn decls_for(src: &[u8], is_kts: bool) -> Result<Vec<Decl>, ParseError> {
    partition::validate_text(src)?;

    let tree = PARSER
        .with(|p| p.borrow_mut().parse(src, None))
        .ok_or(ParseError)?;
    let root = tree.root_node();
    if root.has_error() {
        return Err(ParseError);
    }

    let mut cursor = root.walk();
    let children: Vec<Node> = root.named_children(&mut cursor).collect();

    let mut items = Vec::with_capacity(children.len());
    for node in children {
        items.push(classify_item(node, is_kts, src)?);
    }

    let first_unit_idx = items.iter().position(|it| matches!(it, TopItem::Unit(_)));
    let header_end_candidate = first_unit_idx.and_then(|fi| {
        items[..fi].iter().rev().find_map(|it| match it {
            TopItem::HeaderIsh(node) => Some(end_line(*node)),
            _ => None,
        })
    });

    let mut raw_units = Vec::new();
    for item in items {
        if let TopItem::Unit(units) = item {
            raw_units.extend(units);
        }
    }

    // A header-ish node can share its own line with the first unit
    // (`import a\nclass C {}` packed as `import a; class C {}` on one
    // line, or similar); `clamp_header_end` clamps the candidate down so
    // that shared line rides along with the unit instead, same as
    // typescript/rust (see [`crate::partition::clamp_header_end`]'s own
    // doc).
    let header_end =
        header_end_candidate.and_then(|end| clamp_header_end(end, raw_units[0].start_line));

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

/// A top-level child of `source_file`, classified but not yet merged.
enum TopItem<'a> {
    /// `package_header`, `import`, `file_annotation`, `shebang`, or a
    /// comment — see this module's doc ("Header") for why a comment
    /// counts here, unlike in [`typescript`](crate::typescript)/
    /// [`rust`](crate::rust).
    HeaderIsh(Node<'a>),
    /// Anything not header-ish and not unit-producing — rides forward into
    /// whatever unit follows, same as an unrecognized top-level node in
    /// every other language this crate supports.
    Skip,
    /// One or more units contributed by this single top-level node (more
    /// than one only for a top-level `class`/`object`: head plus members).
    Unit(Vec<RawUnit>),
}

fn classify_item<'a>(node: Node<'a>, is_kts: bool, src: &[u8]) -> Result<TopItem<'a>, ParseError> {
    match node.kind() {
        "package_header" | "import" | "file_annotation" | "shebang" => Ok(TopItem::HeaderIsh(node)),
        "function_declaration" => Ok(TopItem::Unit(vec![classify_function(node, src)?])),
        "class_declaration" => Ok(TopItem::Unit(classify_top_level_class(node, src)?)),
        "object_declaration" => Ok(TopItem::Unit(classify_top_level_object(node, src)?)),
        // A top-level destructuring property (`val (a, b) = ...`) is valid
        // in a `.kts` script (its top level behaves like a function body)
        // even though it "can't happen" in a `.kt` file per docs/design.md
        // §4 — review fix b4: rather than special-case by extension here,
        // this simply never becomes a unit for EITHER (Skip, ride
        // forward), matching this module's general "a shape no table row
        // covers doesn't degrade the whole file" philosophy. A
        // `find_child_kind` check here (rather than inside
        // `classify_property`) keeps that function's own `ParseError` a
        // real "this should be unreachable" guard, not a case this match
        // arm actually exercises.
        "property_declaration" if find_child_kind(node, "variable_declaration").is_some() => {
            Ok(TopItem::Unit(vec![classify_property(node, src)?]))
        }
        "property_declaration" => Ok(TopItem::Skip),
        "type_alias" => Ok(TopItem::Unit(vec![classify_type_alias(node, src)?])),
        "call_expression" if is_kts => match classify_kts_stmt(node, src)? {
            Some(unit) => Ok(TopItem::Unit(vec![unit])),
            None => Ok(TopItem::Skip),
        },
        // review fix m3: `tasks.withType<Test> { ... }` / `configure<X> {
        // ... }` — a generic call with a trailing lambda and no
        // parenthesized arguments — is a known tree-sitter-kotlin-ng
        // misparse (see this module's doc, "`.kts` statements", and
        // docs/design.md §4 Kotlin's own note on it): the grammar reads
        // `<`/`>` as relational operators instead of a type-argument list,
        // producing `binary_expression(binary_expression(callee < T) >
        // lambda_literal)` with no error node. `classify_kts_generic_call`
        // recognizes exactly that shape.
        "binary_expression" if is_kts => match classify_kts_generic_call(node, src)? {
            Some(unit) => Ok(TopItem::Unit(vec![unit])),
            None => Ok(TopItem::Skip),
        },
        _ => Ok(TopItem::Skip),
    }
}

/// One unit as this module sees it, before the shared
/// [`merge_same_line`] pass decides whether it survives as its own
/// [`UnitSpec`] or gets folded into a neighbor.
#[derive(Debug)]
struct RawUnit {
    kind: DeclKind,
    name: String,
    key: String,
    name_span: Option<NameSpan>,
    /// 1-based first line of this unit's own syntactic node — used only by
    /// [`merge_same_line`] (never by [`partition::build_decls`], which
    /// computes a unit's actual start itself).
    start_line: u32,
    syntactic_end: u32,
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

/// The grammar's `type` rule's named alternatives — everything but the bare
/// `dynamic` keyword token, which is never handled as a receiver here (see
/// this module's doc, "Extension functions/properties").
const RECEIVER_TYPE_KINDS: &[&str] = &[
    "user_type",
    "nullable_type",
    "function_type",
    "non_nullable_type",
    "parenthesized_type",
];

/// The receiver-type text immediately preceding `marker` among `node`'s own
/// named children (the `name` field for a function or method, the
/// `variable_declaration` node for a property — never
/// `multi_variable_declaration`: `classify_item` routes a top-level
/// destructuring property to `Skip` before `classify_property` ever runs,
/// see this module's doc, "Multi-variable top-level property") — see also
/// "Extension functions/properties".
fn receiver_type_before(
    node: Node,
    marker: Node,
    src: &[u8],
) -> Result<Option<String>, ParseError> {
    let mut cursor = node.walk();
    let children: Vec<Node> = node.named_children(&mut cursor).collect();
    let Some(idx) = children.iter().position(|c| c.id() == marker.id()) else {
        return Ok(None);
    };
    if idx == 0 {
        return Ok(None);
    }
    let prev = children[idx - 1];
    if RECEIVER_TYPE_KINDS.contains(&prev.kind()) {
        Ok(Some(normalize_type_text(&text(prev, src)?)))
    } else {
        Ok(None)
    }
}

fn classify_function(node: Node, src: &[u8]) -> Result<RawUnit, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let fname = text(name_node, src)?;
    let receiver = receiver_type_before(node, name_node, src)?;
    let name = match receiver {
        Some(r) => format!("{r}.{fname}"),
        None => fname,
    };
    let key = format!("func:{name}");
    Ok(RawUnit::simple(
        DeclKind::Func,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

fn classify_property(node: Node, src: &[u8]) -> Result<RawUnit, ParseError> {
    // `classify_item` only ever calls this once it has already confirmed a
    // `variable_declaration` child is present — a top-level
    // `multi_variable_declaration` property is routed to `Skip` before
    // reaching here (see this module's doc, "Multi-variable top-level
    // property"). The `ok_or(ParseError)` below is therefore unreachable
    // in practice, kept only as a defensive invariant check.
    let var_decl = find_child_kind(node, "variable_declaration").ok_or(ParseError)?;
    let name_node = find_child_kind(var_decl, "identifier").ok_or(ParseError)?;
    let pname = text(name_node, src)?;
    let receiver = receiver_type_before(node, var_decl, src)?;
    let name = match receiver {
        Some(r) => format!("{r}.{pname}"),
        None => pname,
    };
    let (kind, key_prefix) = if find_child_kind(node, "var").is_some() {
        (DeclKind::Var, "var")
    } else {
        (DeclKind::Const, "const")
    };
    let key = format!("{key_prefix}:{name}");
    Ok(RawUnit::simple(
        kind,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

fn classify_type_alias(node: Node, src: &[u8]) -> Result<RawUnit, ParseError> {
    // This grammar's `type_alias` rule names its own identifier field
    // `type`, not `name` — see this module's doc.
    let name_node = field(node, "type").ok_or(ParseError)?;
    let name = text(name_node, src)?;
    let key = format!("type:{name}");
    Ok(RawUnit::simple(
        DeclKind::Type,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

fn classify_top_level_class(node: Node, src: &[u8]) -> Result<Vec<RawUnit>, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let name = text(name_node, src)?;
    let name_span = maybe_span(name_node, src);
    if find_child_kind(node, "interface").is_some() {
        // Kept whole — see this module's doc, "Interfaces".
        Ok(vec![RawUnit::simple(
            DeclKind::Interface,
            name.clone(),
            format!("interface:{name}"),
            name_span,
            node,
        )])
    } else {
        build_type_units(
            node,
            DeclKind::Class,
            name.clone(),
            format!("class:{name}"),
            name_span,
            src,
        )
    }
}

fn classify_top_level_object(node: Node, src: &[u8]) -> Result<Vec<RawUnit>, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let name = text(name_node, src)?;
    let name_span = maybe_span(name_node, src);
    build_type_units(
        node,
        DeclKind::Class,
        name.clone(),
        format!("object:{name}"),
        name_span,
        src,
    )
}

/// Splits a top-level `class`/`object` into its head unit plus one unit per
/// `function_declaration` (`Method`) or nested
/// `class_declaration`/`object_declaration`/`companion_object` (a single
/// opaque unit each) directly in its `class_body`/`enum_class_body` — see
/// this module's doc, "Class and object bodies".
fn build_type_units(
    node: Node,
    kind: DeclKind,
    name: String,
    key: String,
    name_span: Option<NameSpan>,
    src: &[u8],
) -> Result<Vec<RawUnit>, ParseError> {
    let Some(body) =
        find_child_kind(node, "class_body").or_else(|| find_child_kind(node, "enum_class_body"))
    else {
        // No body at all (`value class V(val x: Int)`) — a single unit.
        return Ok(vec![RawUnit::simple(kind, name, key, name_span, node)]);
    };

    let opening_brace_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;

    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();

    let unit_positions: Vec<usize> = members
        .iter()
        .enumerate()
        .filter(|(_, n)| {
            matches!(
                n.kind(),
                "function_declaration"
                    | "class_declaration"
                    | "object_declaration"
                    | "companion_object"
            )
        })
        .map(|(i, _)| i)
        .collect();

    if unit_positions.is_empty() {
        // An empty body, or one with only properties/init/enum
        // entries/etc. — a single unit, same as no body at all.
        return Ok(vec![RawUnit::simple(kind, name, key, name_span, node)]);
    }

    let first_idx = unit_positions[0];
    let head_end = members[..first_idx]
        .iter()
        .rev()
        .find(|n| {
            matches!(
                n.kind(),
                "property_declaration"
                    | "anonymous_initializer"
                    | "secondary_constructor"
                    | "type_alias"
                    | "enum_entry"
            )
        })
        .map(|n| end_line(*n))
        .unwrap_or(opening_brace_line);

    let mut units = vec![RawUnit {
        kind,
        name: name.clone(),
        key,
        name_span,
        start_line: start_line(node),
        syntactic_end: head_end,
    }];

    let last_idx = *unit_positions.last().expect("checked non-empty above");
    for mi in unit_positions {
        let member = members[mi];
        let end = if mi == last_idx {
            end_line(node)
        } else {
            end_line(member)
        };
        let mut unit = match member.kind() {
            "function_declaration" => classify_method(member, &name, src)?,
            "class_declaration" => classify_nested_class_or_interface(member, &name, src)?,
            "object_declaration" => classify_nested_object(member, &name, src)?,
            "companion_object" => classify_nested_companion(member, &name, src)?,
            _ => unreachable!("filtered by unit_positions above"),
        };
        unit.syntactic_end = end;
        units.push(unit);
    }

    Ok(units)
}

fn classify_method(node: Node, owner: &str, src: &[u8]) -> Result<RawUnit, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let fname = text(name_node, src)?;
    // A method that's also an extension function (`fun String.ext() {}`
    // inside a class/object body) folds its receiver in right after the
    // owning type's own name, the same way a top-level extension
    // function's does — review fix b1.
    let receiver = receiver_type_before(node, name_node, src)?;
    let name = match receiver {
        Some(r) => format!("{owner}.{r}.{fname}"),
        None => format!("{owner}.{fname}"),
    };
    let key = format!("method:{name}");
    Ok(RawUnit::simple(
        DeclKind::Method,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

/// A nested `class`/`interface` — see this module's doc, "Nesting is one
/// level deep": always one opaque unit, never itself split.
fn classify_nested_class_or_interface(
    node: Node,
    owner: &str,
    src: &[u8],
) -> Result<RawUnit, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let base = text(name_node, src)?;
    let name = format!("{owner}.{base}");
    let (kind, key_prefix) = if find_child_kind(node, "interface").is_some() {
        (DeclKind::Interface, "interface")
    } else {
        (DeclKind::Class, "class")
    };
    let key = format!("{key_prefix}:{name}");
    Ok(RawUnit::simple(
        kind,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

/// A nested `object` — always one opaque unit, see this module's doc,
/// "Nesting is one level deep".
fn classify_nested_object(node: Node, owner: &str, src: &[u8]) -> Result<RawUnit, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let base = text(name_node, src)?;
    let name = format!("{owner}.{base}");
    let key = format!("object:{name}");
    Ok(RawUnit::simple(
        DeclKind::Class,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

/// A nested `companion object` — always one opaque unit. An unnamed one
/// defaults to `Companion`; a named one uses its own name instead — a
/// decision beyond the spec, see this module's doc, "Nesting is one level
/// deep".
fn classify_nested_companion(node: Node, owner: &str, src: &[u8]) -> Result<RawUnit, ParseError> {
    let (base, name_span) = match field(node, "name") {
        Some(n) => (text(n, src)?, maybe_span(n, src)),
        None => ("Companion".to_string(), None),
    };
    let name = format!("{owner}.{base}");
    let key = format!("object:{name}");
    Ok(RawUnit::simple(DeclKind::Class, name, key, name_span, node))
}

/// Punctuation tokens a receiver type or generic type-argument's own text
/// never needs surrounding whitespace around, in [`normalize_type_text`]:
/// `,`, `<`, `>`, `(`, `)`, `->`, `?`, `.` — checked longest-first so `->`
/// is treated as one token rather than leaving its own `>` to be handled
/// (harmlessly, since by the time the single-char pass runs, `->` already
/// has no surrounding spaces left to strip — but checked first regardless,
/// for clarity).
const NO_SPACE_AROUND: &[&str] = &["->", ",", "<", ">", "(", ")", "?", "."];

/// Normalizes a receiver-type or generic type-argument's own text for use
/// in a `Decl`'s `key`/`name` (review fix m3/b2, Issue #245): collapses
/// every whitespace run to a single space, then removes the space
/// immediately before/after each of [`NO_SPACE_AROUND`]'s tokens — so
/// `Map<String, Int>` and `Map<String,Int>` key identically, and
/// `(Int) -> String` normalizes the same regardless of how its arrow is
/// spaced. Used for a receiver type's own text (the same purpose
/// [`rust`](crate::rust)'s own `collapse_ws` serves for an `impl`'s
/// `Type`/`Trait` field text, but punctuation-aware — Kotlin's generic
/// call-with-trailing-lambda misparse workaround, m3 below, needs a type
/// argument's `<...>` text to key identically regardless of incidental
/// spacing, which plain whitespace-collapsing alone doesn't give).
fn normalize_type_text(s: &str) -> String {
    let mut result = s.split_whitespace().collect::<Vec<_>>().join(" ");
    for tok in NO_SPACE_AROUND {
        result = result.replace(&format!(" {tok}"), tok);
        result = result.replace(&format!("{tok} "), tok);
    }
    result
}

/// Removes every whitespace character — used for a `.kts` `Stmt`'s callee
/// text, the same treatment
/// [`typescript`](crate::typescript)'s `normalize_whitespace` gives one, so
/// a callee written across lines keys the same as one on a single line.
fn strip_ws(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

/// [`kt_callee_name`]'s result: either a named callee, or a signal that the
/// callee isn't identifier/navigation-chain shaped at all (see this
/// module's doc, "`.kts` statements").
enum KtCallee<'a> {
    Named(String, Node<'a>),
    Other,
}

/// Drills through a chain of `call_expression`/`navigation_expression`
/// nodes to the innermost identifier, mirroring
/// [`typescript`](crate::typescript)'s own `callee_name` — see this
/// module's doc, "`.kts` statements".
fn kt_callee_name<'a>(expr: Node<'a>, src: &[u8]) -> Result<KtCallee<'a>, ParseError> {
    match expr.kind() {
        "call_expression" => {
            let inner = expr.named_child(0).ok_or(ParseError)?;
            kt_callee_name(inner, src)
        }
        "navigation_expression" => {
            let object = expr.named_child(0).ok_or(ParseError)?;
            if object.kind() == "call_expression" {
                let inner = object.named_child(0).ok_or(ParseError)?;
                kt_callee_name(inner, src)
            } else {
                Ok(KtCallee::Named(text(expr, src)?, expr))
            }
        }
        "identifier" => Ok(KtCallee::Named(text(expr, src)?, expr)),
        _ => Ok(KtCallee::Other),
    }
}

/// Drills for a child of kind `kind` reachable from `call` — checking
/// `call`'s own children first, then, only if absent, drilling down
/// through `call`'s own head the same way [`kt_callee_name`] does (through
/// a `call_expression` head directly, or through a `navigation_expression`
/// head's own object when THAT'S a `call_expression`) — see this module's
/// doc, "`.kts` statements", for why this (not simply `call`'s own direct
/// children) is what makes `tasks.register("x") { ... }` key on `"x"`.
/// Review fix b3 extends this to the `navigation_expression` case too, so
/// a chained call like `tasks.named("x").configure { ... }` also keys on
/// the innermost call's own `"x"`, not nothing — matching
/// `kt_callee_name`'s own "most inner call" rule for the callee itself.
/// Shared by [`kt_value_arguments`] and [`kt_type_arguments`] (review fix
/// c1), which are just this parameterized by which child kind they want.
fn kt_drill_for<'a>(call: Node<'a>, kind: &str) -> Option<Node<'a>> {
    if let Some(found) = find_child_kind(call, kind) {
        return Some(found);
    }
    let head = call.named_child(0)?;
    match head.kind() {
        "call_expression" => kt_drill_for(head, kind),
        "navigation_expression" => {
            let object = head.named_child(0)?;
            if object.kind() == "call_expression" {
                kt_drill_for(object, kind)
            } else {
                None
            }
        }
        _ => None,
    }
}

fn kt_value_arguments(call: Node) -> Option<Node> {
    kt_drill_for(call, "value_arguments")
}

/// The nearest `type_arguments` reachable from `call`, by the same
/// drilling `kt_value_arguments` uses (review fix c1): a generic call
/// this grammar parses correctly (`tasks.register<Copy>("copyX") { ... }`,
/// or `tasks.withType<Map<A, B>> { ... }` — nested generics disambiguate
/// the grammar's own `<`/`>` ambiguity even with no parenthesized
/// arguments at all, unlike the single-simple-type-argument case
/// [`classify_kts_generic_call`] works around) carries its own
/// `type_arguments` field on whichever call node its `value_arguments`
/// would be on too.
fn kt_type_arguments(call: Node) -> Option<Node> {
    kt_drill_for(call, "type_arguments")
}

/// A `value_argument`'s own expression — always its last named child,
/// regardless of an optional leading `name =` or `*` spread marker before
/// it.
fn kt_value_argument_expr(arg: Node) -> Option<Node> {
    let n = arg.named_child_count() as u32;
    if n == 0 { None } else { arg.named_child(n - 1) }
}

/// A fixed string-literal argument's content — `None` for anything else,
/// including a `string_literal`/`multiline_string_literal` with template
/// interpolation (`"$x"`/`"${x}"`), which has no fixed content to key on
/// (see this module's doc, "`.kts` statements"). `multiline_string_literal`
/// (`"""raw"""`) is a plain string literal too, per review fix b3 —
/// its content nodes are the grammar's own `_multiline_string_content`,
/// aliased to the SAME `string_content` node kind a regular `string_literal`
/// uses, so no separate content-extraction logic is needed for it. Returns
/// `(key_part, name_part)`: `key_part` is the literal's content with its
/// surrounding quotes (and, for a raw string, its `"""` delimiters) stripped
/// (but not otherwise unescaped, same as [`rust`](crate::rust)'s own
/// `string_literal_arg`); `name_part` is the literal exactly as written.
fn kt_string_literal_content(
    node: Node,
    src: &[u8],
) -> Result<Option<(String, String)>, ParseError> {
    if !matches!(node.kind(), "string_literal" | "multiline_string_literal") {
        return Ok(None);
    }
    let mut cursor = node.walk();
    if node
        .named_children(&mut cursor)
        .any(|c| c.kind() == "interpolation")
    {
        return Ok(None);
    }
    let raw = text(node, src)?;
    let mut cursor = node.walk();
    let mut content = String::new();
    for child in node.named_children(&mut cursor) {
        if matches!(child.kind(), "string_content" | "escape_sequence") {
            content.push_str(&text(child, src)?);
        }
    }
    Ok(Some((content, raw)))
}

/// `tasks.withType<Test> { ... }` / `configure<X> { ... }` — see this
/// module's doc ("`.kts` statements") and docs/design.md §4 Kotlin for the
/// upstream tree-sitter-kotlin-ng misparse this works around (review fix
/// m3): `node` must be a `binary_expression` whose `right` field is a
/// `lambda_literal` and whose `operator` field is literally `>`, and whose
/// `left` field is IN TURN a `binary_expression` whose own `operator` is
/// `<` — i.e. exactly the shape this grammar produces for a generic call
/// with a trailing lambda and no parenthesized arguments. Anything else (a
/// real comparison chain, which could never plausibly end in a bare lambda
/// literal as its right-hand side anyway) returns `None`, letting the
/// top-level `binary_expression` fall through to `Skip` instead. The type
/// argument's own text is normalized the same way a receiver type's is
/// ([`normalize_type_text`], review fix b2) so `Map<String, Int>` and
/// `Map<String,Int>` would key identically here too.
fn classify_kts_generic_call(node: Node, src: &[u8]) -> Result<Option<RawUnit>, ParseError> {
    let outer_op = field(node, "operator").ok_or(ParseError)?;
    let right = field(node, "right").ok_or(ParseError)?;
    if outer_op.kind() != ">" || right.kind() != "lambda_literal" {
        return Ok(None);
    }
    let inner = field(node, "left").ok_or(ParseError)?;
    if inner.kind() != "binary_expression" {
        return Ok(None);
    }
    let inner_op = field(inner, "operator").ok_or(ParseError)?;
    if inner_op.kind() != "<" {
        return Ok(None);
    }
    let callee_expr = field(inner, "left").ok_or(ParseError)?;
    let type_arg = field(inner, "right").ok_or(ParseError)?;

    let (callee_text, callee_node) = match kt_callee_name(callee_expr, src)? {
        KtCallee::Named(t, n) => (strip_ws(&t), n),
        KtCallee::Other => return Ok(None),
    };
    let type_arg_text = normalize_type_text(&text(type_arg, src)?);

    let name = format!("{callee_text}<{type_arg_text}>");
    let key = format!("stmt:{name}");
    Ok(Some(RawUnit::simple(
        DeclKind::Stmt,
        name,
        key,
        maybe_span(callee_node, src),
        node,
    )))
}

fn classify_kts_stmt(node: Node, src: &[u8]) -> Result<Option<RawUnit>, ParseError> {
    let head = node.named_child(0).ok_or(ParseError)?;
    let (callee_text, callee_node) = match kt_callee_name(head, src)? {
        KtCallee::Named(t, n) => (strip_ws(&t), n),
        KtCallee::Other => return Ok(None),
    };

    let first_arg = kt_value_arguments(node)
        .and_then(|va| va.named_child(0))
        .and_then(kt_value_argument_expr);
    let literal = match first_arg {
        Some(expr) => kt_string_literal_content(expr, src)?,
        None => None,
    };

    let (name, key) = match literal {
        Some((content, raw)) => (
            format!("{callee_text} {raw}"),
            format!("stmt:{callee_text}:{content}"),
        ),
        // review fix c1: when there's no string-literal first argument to
        // key on, fold a real `type_arguments` field into the key instead
        // — not just for the m3 misparse workaround, but for a call this
        // grammar already parses correctly, too. This keeps
        // `tasks.withType<Test> { ... }` and `tasks.withType<Map<A, B>> {
        // ... }` keying the same way regardless of which of the two this
        // grammar version happens to parse as (a `binary_expression`
        // misparse or a real `call_expression`), so a future grammar fix
        // for the m3 bug wouldn't silently change every such key.
        None => match kt_type_arguments(node) {
            Some(ta) => {
                let ta_text = normalize_type_text(&text(ta, src)?);
                (
                    format!("{callee_text}{ta_text}"),
                    format!("stmt:{callee_text}{ta_text}"),
                )
            }
            None => (callee_text.clone(), format!("stmt:{callee_text}")),
        },
    };

    Ok(Some(RawUnit::simple(
        DeclKind::Stmt,
        name,
        key,
        maybe_span(callee_node, src),
        node,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    /// `line:name` of each call site (columns read back through the line).
    fn call_names(path: &str, src: &str, lines: &[u32]) -> Vec<String> {
        let set: std::collections::BTreeSet<u32> = if lines.is_empty() {
            (1..=src.split('\n').count() as u32).collect()
        } else {
            lines.iter().copied().collect()
        };
        crate::call_sites(path, src.as_bytes(), &set)
            .into_iter()
            .map(|c| {
                let line = src.split('\n').nth(c.line as usize - 1).unwrap();
                let name: String = line.chars().skip(c.start).take(c.end - c.start).collect();
                format!("{}:{name}", c.line)
            })
            .collect()
    }

    fn decls(src: &str) -> Vec<Decl> {
        match KotlinLanguage.decls(src.as_bytes()) {
            Ok(d) => d,
            Err(e) => panic!("expected successful parse, got {e:?}\nsrc:\n{src}"),
        }
    }

    fn kts_decls(src: &str) -> Vec<Decl> {
        match KotlinScriptLanguage.decls(src.as_bytes()) {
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
    /// gap-free, start at line 1, and end at the file's line count.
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
    // these are Kotlin-specific behaviors. ---

    #[test]
    fn plain_top_level_function() {
        let d = decls("fun f() {}\n");
        let f = find(&d, "func:f");
        assert_eq!(f.name, "f");
        assert_eq!(f.kind, DeclKind::Func);
        assert_partitions(&d, line_count("fun f() {}\n"));
    }

    #[test]
    fn extension_function_and_property() {
        let src = "fun String.ext(): Int = this.length\n\nval String.len2: Int\n    get() = this.length\n";
        let d = decls(src);
        let f = find(&d, "func:String.ext");
        assert_eq!(f.name, "String.ext");
        let p = find(&d, "const:String.len2");
        assert_eq!(p.name, "String.len2");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn val_and_const_val_are_const_var_is_var() {
        let src = "val a: Int = 1\nconst val b: Int = 2\nvar c: Int = 3\n";
        let d = decls(src);
        assert_eq!(find(&d, "const:a").kind, DeclKind::Const);
        assert_eq!(find(&d, "const:b").kind, DeclKind::Const);
        assert_eq!(find(&d, "var:c").kind, DeclKind::Var);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn type_alias_kind_and_key() {
        let d = decls("typealias Foo = List<Int>\n");
        let t = find(&d, "type:Foo");
        assert_eq!(t.kind, DeclKind::Type);
        assert_eq!(t.name, "Foo");
    }

    #[test]
    fn modifiers_and_annotations_do_not_affect_key() {
        let a = decls("fun f() {}\n");
        let b = decls("private suspend inline fun f() {}\n");
        assert_eq!(find(&a, "func:f").key, find(&b, "func:f").key);
        let c = decls("@Deprecated(\"x\")\npublic fun f() {}\n");
        assert_eq!(find(&a, "func:f").key, find(&c, "func:f").key);

        let pa = decls("val x: Int = 1\n");
        let pb = decls("private const val x: Int = 1\n");
        assert_eq!(find(&pa, "const:x").key, find(&pb, "const:x").key);

        let ca = decls("class C\n");
        let cb = decls("data class C(val x: Int)\n");
        assert_eq!(find(&ca, "class:C").key, find(&cb, "class:C").key);
        let cc = decls("sealed class C\n");
        assert_eq!(find(&ca, "class:C").key, find(&cc, "class:C").key);
        let cd = decls("value class C(val x: Int)\n");
        assert_eq!(find(&ca, "class:C").key, find(&cd, "class:C").key);
        let ce = decls("annotation class C\n");
        assert_eq!(find(&ca, "class:C").key, find(&ce, "class:C").key);
    }

    #[test]
    fn overloads_are_not_merged_and_dedupe_with_hash_number() {
        let src = "fun f(x: Int) {}\nfun f(x: String) {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "func:f").kind, DeclKind::Func);
        assert_eq!(find(&d, "func:f#2").kind, DeclKind::Func);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn class_head_and_method_boundary() {
        let src = "class Foo(val x: Int) {\n    val y: Int = 1\n\n    init {\n        println(y)\n    }\n\n    fun bar(): Int {\n        return x\n    }\n\n    fun baz() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "class:Foo");
        assert_eq!(head.kind, DeclKind::Class);
        assert_eq!(head.start_line, 1);
        // head ends after the init block (the last property/init before
        // the first method) plus the blank line that follows it (absorbed
        // by `partition::build_decls`, same as every other unit's end).
        assert_eq!(head.end_line, 7);
        let bar = find(&d, "method:Foo.bar");
        assert_eq!(bar.start_line, 8);
        let baz = find(&d, "method:Foo.baz");
        assert_eq!(
            baz.end_line,
            line_count(src),
            "last method owns the class's own closing brace"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn class_with_no_methods_or_nested_types_is_one_unit() {
        let src = "class Foo(val x: Int) {\n    val y: Int = 1\n}\n";
        let d = decls(src);
        let head = find(&d, "class:Foo");
        assert_eq!(head.start_line, 1);
        assert_eq!(head.end_line, line_count(src));
        assert!(d.iter().all(|x| x.kind != DeclKind::Method));
    }

    #[test]
    fn bodyless_class_is_one_unit() {
        let d = decls("value class V(val x: Int)\n");
        let v = find(&d, "class:V");
        assert_eq!(v.start_line, 1);
        assert_eq!(v.end_line, 1);
    }

    #[test]
    fn object_declaration_is_class_kind_with_object_key() {
        let src = "object O {\n    fun f() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "object:O");
        assert_eq!(head.kind, DeclKind::Class);
        let f = find(&d, "method:O.f");
        assert_eq!(f.kind, DeclKind::Method);
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn interface_is_a_single_unit_never_split() {
        let src = "interface I {\n    fun a()\n\n    fun b(): Int\n}\n";
        let d = decls(src);
        let i = find(&d, "interface:I");
        assert_eq!(i.kind, DeclKind::Interface);
        assert_eq!(i.start_line, 1);
        assert_eq!(i.end_line, line_count(src));
        assert!(d.iter().all(|x| x.kind != DeclKind::Method));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn fun_interface_is_also_kept_whole() {
        let src = "fun interface FI {\n    fun m(): Int\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "interface:FI").kind, DeclKind::Interface);
    }

    #[test]
    fn nested_class_object_interface_and_companion() {
        let src = "class C {\n    fun m() {}\n\n    class Inner {\n        fun deep() {}\n    }\n\n    object Obj {\n        fun deep() {}\n    }\n\n    interface Iface {\n        fun deep()\n    }\n\n    companion object {\n        fun co() {}\n    }\n}\n";
        let d = decls(src);
        let inner = find(&d, "class:C.Inner");
        assert_eq!(inner.kind, DeclKind::Class);
        assert_eq!(inner.name, "C.Inner");
        let obj = find(&d, "object:C.Obj");
        assert_eq!(obj.kind, DeclKind::Class);
        let iface = find(&d, "interface:C.Iface");
        assert_eq!(iface.kind, DeclKind::Interface);
        let comp = find(&d, "object:C.Companion");
        assert_eq!(comp.name, "C.Companion");
        // nested types are opaque: no method units leak out of them.
        assert!(d.iter().all(|x| x.key != "method:deep"));
        assert_eq!(
            find(&d, "object:C.Companion").end_line,
            line_count(src),
            "last member owns the outer class's own closing brace"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn named_companion_object_uses_its_own_name() {
        let src = "class C {\n    companion object Factory {\n        fun make() {}\n    }\n}\n";
        let d = decls(src);
        let comp = find(&d, "object:C.Factory");
        assert_eq!(comp.name, "C.Factory");
    }

    #[test]
    fn enum_class_entries_are_part_of_the_head() {
        let src = "enum class Color {\n    RED, GREEN;\n\n    fun hex(): String = \"x\"\n}\n";
        let d = decls(src);
        let head = find(&d, "class:Color");
        assert_eq!(head.kind, DeclKind::Class);
        assert_eq!(head.end_line, 3, "entries and the ; belong to the head");
        let hex = find(&d, "method:Color.hex");
        assert_eq!(hex.start_line, 4);
        assert_eq!(hex.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn kdoc_and_annotation_attach_to_the_next_declaration() {
        let src = "fun a() {}\n\n/** doc for b */\n@Deprecated(\"x\")\nfun b() {}\n";
        let d = decls(src);
        let a = find(&d, "func:a");
        assert_eq!(a.end_line, 2, "blank line after a belongs to a");
        let b = find(&d, "func:b");
        assert_eq!(b.start_line, 3, "doc comment and annotation ride with b");
        assert_eq!(b.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn blank_line_absorption_after_a_unit() {
        let src = "fun a() {}\n\n\nfun b() {}\n";
        let d = decls(src);
        let a = find(&d, "func:a");
        assert_eq!(a.end_line, 3, "both blank lines belong to a");
        let b = find(&d, "func:b");
        assert_eq!(b.start_line, 4);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn header_covers_package_import_and_file_annotation() {
        let src = "@file:JvmName(\"Foo\")\n\npackage com.example\n\nimport kotlin.math.max\n\nfun f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.name, "");
        assert_eq!(h.name_span, None);
        assert_eq!(
            h.end_line, 6,
            "the blank line after the import is absorbed too"
        );
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 7);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn leading_license_comment_before_package_still_ends_up_in_the_header() {
        // Not because the comment is itself header-ish (it isn't — see
        // this module's doc, "Header") — the header simply always starts
        // at line 1, and `package`'s own end line is still the header-end
        // candidate here regardless of the comment sitting in front of it.
        let src = "// Copyright 2026\npackage com.example\n\nclass C\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(
            h.end_line, 3,
            "the blank line after package is absorbed too"
        );
        let c = find(&d, "class:C");
        assert_eq!(c.start_line, 4);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn kdoc_after_the_last_import_still_attaches_to_the_first_declaration() {
        // m1 review fix: a comment is never header-ish, even for the
        // file's very first declaration — the header ends at the last
        // import (plus its trailing blank run), and the doc comment right
        // after it belongs to `f`, not the header.
        let src = "package a\n\nimport b.C\n\n/** Doc */\nfun f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 4);
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 5, "the doc comment rides with f");
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn leading_kdoc_with_no_package_or_import_attaches_to_the_first_declaration() {
        // m1 review fix: with no package/import/file annotation at all,
        // there's no header-ish candidate, so this falls into the shared
        // `header_end_candidate: None` case — a leading comment on line 1
        // means no header decl at all, and it becomes part of `f`'s own
        // unit, same as typescript's equivalent case.
        let src = "/** Doc */\nfun f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "header"));
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 1, "the doc comment rides with f");
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn no_header_content_means_no_header_decl() {
        let src = "fun f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "header"));
        assert_eq!(find(&d, "func:f").start_line, 1);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn kts_plugins_and_dependencies_blocks() {
        let src = "plugins {\n    id(\"x\")\n}\n\ndependencies {\n    implementation(\"y\")\n}\n";
        let d = kts_decls(src);
        let plugins = find(&d, "stmt:plugins");
        assert_eq!(plugins.kind, DeclKind::Stmt);
        assert_eq!(plugins.name, "plugins");
        let deps = find(&d, "stmt:dependencies");
        assert_eq!(deps.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn kts_tasks_register_keys_on_its_string_argument() {
        let src = "tasks.register(\"x\") {\n    doLast {}\n}\n";
        let d = kts_decls(src);
        let t = find(&d, "stmt:tasks.register:x");
        assert_eq!(t.name, "tasks.register \"x\"");
        assert_eq!(t.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn kt_top_level_call_is_not_a_stmt_unit() {
        // `.kt` (not `.kts`): a bare top-level call isn't valid Kotlin —
        // it's Skip, never header-ish and never a Stmt unit. With no
        // header-ish content at all, there's no header decl either, so the
        // stray call (and the blank line after it) simply becomes part of
        // the next real unit's own range — same as an unrecognized
        // top-level statement in any other language here — rather than a
        // ParseError.
        let src = "foo()\n\nfun f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.kind != DeclKind::Stmt));
        assert!(d.iter().all(|x| x.kind != DeclKind::Header));
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 1, "the stray call and blank line ride into f");
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn syntax_error_degrades_to_parse_error() {
        assert_eq!(outline("Main.kt", b"fun f(( {}"), Outline::ParseError);
    }

    /// Pins a known upstream tree-sitter-kotlin-ng 1.1.0 bug (review m2):
    /// a class/object/interface body whose last member ends on the SAME
    /// line as the closing `}` gets an `ERROR` node (the external
    /// scanner's semicolon-insertion heuristic misfires with no preceding
    /// newline) — see docs/design.md §4 Kotlin's own note on it
    /// (tree-sitter-grammars/tree-sitter-kotlin#10/#12 upstream). Neither
    /// fwcd's `tree-sitter-kotlin` (same bug, and outright incompatible
    /// with this workspace's `tree-sitter 0.27`) nor a self-maintained
    /// fork is an improvement worth the cost — see that same design.md
    /// note for the measured comparison. This test exists so a future
    /// grammar upgrade that happens to fix this is noticed (a newly
    /// PASSING assertion here is the signal to revisit this note, not a
    /// failure to chase).
    #[test]
    fn known_bug_same_line_closing_brace_after_last_member_is_a_parse_error() {
        assert_eq!(
            outline("Main.kt", b"class C { val x = 1 }\n"),
            Outline::ParseError
        );
        assert_eq!(
            outline("Main.kt", b"interface I { fun a() }\n"),
            Outline::ParseError
        );
        assert_eq!(
            outline("Main.kt", b"enum class E { A; fun f() = 1 }\n"),
            Outline::ParseError
        );
        // A newline before the closing brace avoids the bug entirely.
        assert!(matches!(
            outline("Main.kt", b"class C {\n    val x = 1\n}\n"),
            Outline::Decls(_)
        ));
    }

    #[test]
    fn empty_file_is_a_single_header_unit() {
        let d = decls("");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].start_line, 1);
        assert_eq!(d[0].end_line, 1);
    }

    // --- review fix b8: additional coverage ---

    #[test]
    fn name_span_for_top_level_function_and_extension_function() {
        let d = decls("fun f() {}\n");
        assert_eq!(
            find(&d, "func:f").name_span,
            Some(NameSpan {
                line: 1,
                start_char: 4,
                end_char: 5
            })
        );

        let d2 = decls("fun String.ext() {}\n");
        assert_eq!(
            find(&d2, "func:String.ext").name_span,
            Some(NameSpan {
                line: 1,
                start_char: 11,
                end_char: 14
            }),
            "name_span points at just the method name, not the receiver"
        );
    }

    #[test]
    fn name_span_for_method_and_extension_method() {
        let d = decls("class C {\n    fun m() {}\n}\n");
        assert_eq!(
            find(&d, "method:C.m").name_span,
            Some(NameSpan {
                line: 2,
                start_char: 8,
                end_char: 9
            })
        );

        let d2 = decls("class C {\n    fun String.ext() {}\n}\n");
        assert_eq!(
            find(&d2, "method:C.String.ext").name_span,
            Some(NameSpan {
                line: 2,
                start_char: 15,
                end_char: 18
            })
        );
    }

    #[test]
    fn name_span_for_nested_type_and_named_companion() {
        let d = decls("class C {\n    fun m() {}\n\n    class Inner\n}\n");
        assert_eq!(
            find(&d, "class:C.Inner").name_span,
            Some(NameSpan {
                line: 4,
                start_char: 10,
                end_char: 15
            })
        );

        let d2 = decls(
            "class C {\n    fun m() {}\n\n    companion object Factory {\n        fun f() {}\n    }\n}\n",
        );
        assert_eq!(
            find(&d2, "object:C.Factory").name_span,
            Some(NameSpan {
                line: 4,
                start_char: 21,
                end_char: 28
            }),
            "name_span points at the companion's own given name, not the `companion object` keywords"
        );
    }

    #[test]
    fn name_span_for_kts_stmt() {
        let d = kts_decls("plugins {\n}\n");
        assert_eq!(
            find(&d, "stmt:plugins").name_span,
            Some(NameSpan {
                line: 1,
                start_char: 0,
                end_char: 7
            })
        );
    }

    #[test]
    fn crlf_line_endings_are_handled() {
        let src = "fun f() {}\r\n\r\nfun g() {}\r\n";
        let d = decls(src);
        let f = find(&d, "func:f");
        assert_eq!(f.end_line, 2, "the blank CRLF-only line is absorbed too");
        let g = find(&d, "func:g");
        assert_eq!(g.start_line, 3);
        assert_eq!(g.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn non_utf8_input_yields_parse_error() {
        assert_eq!(
            outline("Main.kt", &[0xff, 0xfe, 0x00, 0x61]),
            Outline::ParseError
        );
    }

    #[test]
    fn nul_byte_input_yields_parse_error() {
        assert_eq!(outline("Main.kt", b"fun f() {\0}"), Outline::ParseError);
    }

    #[test]
    fn same_line_properties_merge_into_one_unit() {
        // `partition::build_decls` hard-errors on two units packed onto one
        // source line unless the language folds them together first
        // (`merge_same_line`) — Kotlin's automatic semicolon insertion
        // allows exactly this (`val a = 1; val b = 2`), so it must be
        // handled the same way typescript/rust handle it.
        let src = "val a = 1; val b = 2\n";
        let d = decls(src);
        assert_eq!(d.len(), 1, "packed properties merge into one unit: {d:#?}");
        let a = find(&d, "const:a");
        assert_eq!(a.start_line, 1);
        assert_eq!(a.end_line, line_count(src));
        assert!(d.iter().all(|x| x.key != "const:b"));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn object_head_and_method_boundary() {
        let src = "object O {\n    val y = 1\n\n    fun bar() {}\n\n    fun baz() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "object:O");
        assert_eq!(head.kind, DeclKind::Class);
        assert_eq!(head.start_line, 1);
        assert_eq!(head.end_line, 3, "the property and its trailing blank line");
        let bar = find(&d, "method:O.bar");
        assert_eq!(bar.start_line, 4);
        assert_eq!(bar.end_line, 5, "bar's own trailing blank line, not baz's");
        let baz = find(&d, "method:O.baz");
        assert_eq!(baz.start_line, 6);
        assert_eq!(
            baz.end_line,
            line_count(src),
            "the last method owns the object's own closing brace"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn secondary_constructor_is_absorbed_like_a_property() {
        let src = "class C(val x: Int) {\n    constructor() : this(0)\n\n    fun m() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "class:C");
        assert_eq!(head.start_line, 1);
        assert_eq!(
            head.end_line, 3,
            "the secondary constructor and its trailing blank line ride with the head"
        );
        let m = find(&d, "method:C.m");
        assert_eq!(m.start_line, 4);
        assert_eq!(m.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn enum_entry_with_its_own_body_is_absorbed_into_the_head() {
        let src = "enum class Color {\n    RED {\n        override fun hex() = \"F00\"\n    },\n    GREEN;\n\n    fun describe() = \"c\"\n}\n";
        let d = decls(src);
        let head = find(&d, "class:Color");
        assert_eq!(head.kind, DeclKind::Class);
        assert_eq!(head.start_line, 1);
        assert_eq!(
            head.end_line, 6,
            "both entries, including RED's own body, belong to the head"
        );
        let describe = find(&d, "method:Color.describe");
        assert_eq!(describe.start_line, 7);
        assert_eq!(describe.end_line, line_count(src));
        assert!(
            d.iter()
                .all(|x| x.key != "method:Color.hex" && x.key != "method:hex"),
            "RED's own override never leaks out as its own unit: {d:#?}"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn type_parameters_do_not_affect_the_key() {
        let a = decls("fun <T> f(x: T) {}\n");
        let b = decls("fun <U> f(x: U) {}\n");
        assert_eq!(find(&a, "func:f").key, find(&b, "func:f").key);
    }

    #[test]
    fn extension_receiver_whitespace_and_type_argument_spacing_do_not_affect_the_key() {
        // review fix b2: `,`/`<`/`>`/`(`/`)`/`->`/`?`/`.` never need
        // surrounding whitespace to key identically.
        let a = decls("fun Map<String, Int>.f() {}\n");
        let b = decls("fun Map<String,Int>.f() {}\n");
        assert_eq!(
            find(&a, "func:Map<String,Int>.f").key,
            find(&b, "func:Map<String,Int>.f").key
        );
    }

    #[test]
    fn kts_generic_call_with_trailing_lambda_keys_on_its_type_argument() {
        // review fix m3: the tree-sitter-kotlin-ng misparse of a generic
        // call with a trailing lambda and no parenthesized arguments
        // (docs/design.md §4 Kotlin, upstream issues #10/#12) — see this
        // module's doc, "`.kts` statements".
        let d = kts_decls("tasks.withType<Test> {\n    useJUnitPlatform()\n}\n");
        let t = find(&d, "stmt:tasks.withType<Test>");
        assert_eq!(t.kind, DeclKind::Stmt);
        assert_eq!(t.name, "tasks.withType<Test>");
        assert_eq!(
            t.end_line,
            line_count("tasks.withType<Test> {\n    useJUnitPlatform()\n}\n")
        );

        let d2 = kts_decls("configure<X> {\n}\n");
        assert_eq!(find(&d2, "stmt:configure<X>").kind, DeclKind::Stmt);

        // Spacing around `<`/`>` never affects the key.
        let d3 = kts_decls("tasks.withType < KotlinCompile > {\n}\n");
        assert_eq!(
            find(&d3, "stmt:tasks.withType<KotlinCompile>").kind,
            DeclKind::Stmt
        );
    }

    #[test]
    fn kts_string_argument_wins_over_a_type_argument() {
        // `tasks.register<Copy>("copyX") { ... }` never hits the m3
        // misparse at all (the grammar parses it as an ordinary
        // `call_expression` with a real `type_arguments` field) — review
        // fix c1: a string-literal first argument still keys the unit
        // (`stmt:tasks.register:copyX`), same as before c1 existed; the
        // type argument (`<Copy>`) is only folded in when there's no such
        // string to key on instead (see the `c1_*` tests below).
        let d = kts_decls("tasks.register<Copy>(\"copyX\") {\n    from(\"a\")\n}\n");
        let t = find(&d, "stmt:tasks.register:copyX");
        assert_eq!(t.kind, DeclKind::Stmt);
    }

    #[test]
    fn kts_raw_string_argument_is_a_literal() {
        // review fix b3.
        let d = kts_decls("tasks.register(\"\"\"raw\"\"\") {\n}\n");
        assert_eq!(find(&d, "stmt:tasks.register:raw").kind, DeclKind::Stmt);
    }

    #[test]
    fn kts_chained_call_keys_on_the_innermost_calls_first_argument() {
        // review fix b3: `tasks.named("x").configure { ... }` — the callee
        // ("tasks.named") and the string argument ("x") both come from the
        // INNER call, not the outer navigation-plus-lambda wrapper, which
        // has no `value_arguments` of its own at all.
        let d = kts_decls("tasks.named(\"x\").configure {\n}\n");
        let t = find(&d, "stmt:tasks.named:x");
        assert_eq!(t.kind, DeclKind::Stmt);
        assert_eq!(t.name, "tasks.named \"x\"");
    }

    #[test]
    fn kts_top_level_destructuring_is_skip_not_parse_error() {
        // review fix b4: unlike a `.kt` file (where this "can't happen" per
        // docs/design.md §4), a `.kts` script's top level behaves like a
        // function body, so `val (a, b) = ...` is ordinary, legal Kotlin
        // there — it must never degrade the whole file to a ParseError.
        let src = "val (a, b) = Pair(1, 2)\n\nfun f() {}\n";
        let d = kts_decls(src);
        assert!(d.iter().all(|x| x.key != "const:a" && x.key != "const:b"));
        let f = find(&d, "func:f");
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    // --- review round 2 fixes: c1, c2 ---

    #[test]
    fn c1_generic_call_with_nested_type_argument_keys_on_the_type_arguments() {
        // `tasks.withType<Map<A, B>> { ... }` doesn't hit the m3 misparse
        // (a nested generic argument disambiguates the grammar's own
        // `<`/`>` reading even with no parenthesized arguments at all), so
        // it comes through as an ordinary `call_expression` with a real
        // `type_arguments` field — c1 folds that field into the key the
        // same way m3 does for the misparsed shape, spacing-normalized.
        let d = kts_decls("tasks.withType<Map<A, B>> {\n}\n");
        let t = find(&d, "stmt:tasks.withType<Map<A,B>>");
        assert_eq!(t.kind, DeclKind::Stmt);
        assert_eq!(t.name, "tasks.withType<Map<A,B>>");
    }

    #[test]
    fn c1_generic_call_with_non_string_value_argument_keys_on_the_type_argument() {
        // `foo<A>(1) { ... }`: a real `type_arguments` field IS present,
        // but the first value argument (`1`) isn't a string literal, so
        // c1 folds the type argument into the key instead of the ignored
        // `1`.
        let d = kts_decls("foo<A>(1) {\n}\n");
        assert_eq!(find(&d, "stmt:foo<A>").kind, DeclKind::Stmt);
    }

    #[test]
    fn kts_shebang_is_part_of_the_header() {
        let src = "#!/usr/bin/env kotlin\n\nfun f() {}\n";
        let d = kts_decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 2);
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 3);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn kts_string_template_argument_has_no_content_to_key_on() {
        let d = kts_decls("tasks.register(\"${x}\") {\n}\n");
        let t = find(&d, "stmt:tasks.register");
        assert_eq!(t.kind, DeclKind::Stmt);
        assert!(
            d.iter().all(|x| !x.key.starts_with("stmt:tasks.register:")),
            "an interpolated string never contributes fixed content: {d:#?}"
        );
    }

    #[test]
    fn kts_named_argument_still_keys_on_its_string_value() {
        let d = kts_decls("tasks.register(name = \"x\") {\n}\n");
        let t = find(&d, "stmt:tasks.register:x");
        assert_eq!(t.kind, DeclKind::Stmt);
        assert_eq!(t.name, "tasks.register \"x\"");
    }

    #[test]
    fn kts_real_comparisons_are_not_units() {
        // Neither `x > 1` nor `a < b` has a `lambda_literal` on the outer
        // operator's right-hand side, so `classify_kts_generic_call`
        // never misdetects a real comparison as a generic call.
        let d1 = kts_decls("x > 1\n");
        assert!(d1.iter().all(|x| x.kind != DeclKind::Stmt));
        let d2 = kts_decls("a < b\n");
        assert!(d2.iter().all(|x| x.kind != DeclKind::Stmt));
    }

    #[test]
    fn kt_generic_call_misparse_and_destructuring_are_both_skip() {
        // Neither shape is valid `.kt` syntax at all, but this permissive
        // grammar parses both without error regardless of extension —
        // `KotlinLanguage` (not `KotlinScriptLanguage`) must treat both as
        // Skip: never a unit, never a ParseError.
        let src1 = "tasks.withType<Test> {\n}\n\nfun f() {}\n";
        let d1 = decls(src1);
        assert!(d1.iter().all(|x| x.kind != DeclKind::Stmt));
        assert_eq!(find(&d1, "func:f").end_line, line_count(src1));
        assert_partitions(&d1, line_count(src1));

        let src2 = "val (a, b) = Pair(1, 2)\n\nfun f() {}\n";
        let d2 = decls(src2);
        assert!(d2.iter().all(|x| x.key != "const:a" && x.key != "const:b"));
        assert_eq!(find(&d2, "func:f").end_line, line_count(src2));
        assert_partitions(&d2, line_count(src2));
    }

    #[test]
    fn calls_picks_names_of_plain_and_member_calls() {
        let src = "fun g() {\n f()\n foo<T>()\n a!!.b()\n this@Outer.f()\n super<A>.f()\n super.f()\n pkg.Foo()\n a?.b()\n run { }\n foo(1) { }\n a.b.c()\n}\n";
        assert_eq!(
            call_names("a.kt", src, &[]),
            [
                "2:f", "3:foo", "4:b", "5:f", "6:f", "7:f", "8:Foo", "9:b", "10:run", "11:foo",
                "12:c"
            ]
        );
    }

    #[test]
    fn calls_picks_infix_and_delegation_constructors() {
        let src = "fun g() {\n a to b\n 0 until n\n x foo y\n}\nclass B : A(1)\nclass C : pkg.Base<T>(x), I\nval o = object : Base(x) {}\n";
        assert_eq!(
            call_names("a.kt", src, &[]),
            ["2:to", "3:until", "4:foo", "6:A", "7:Base", "8:Base"]
        );
    }

    /// Asserts each `(src, expected)`: the text parses without error and its
    /// call names (line numbers dropped) are `expected`.
    fn check_calls(path: &str, cases: &[(&str, &[&str])]) {
        for (src, expected) in cases {
            let tree = PARSER.with(|p| p.borrow_mut().parse(*src, None)).unwrap();
            assert!(
                !tree.root_node().has_error(),
                "{src:?}: {}",
                tree.root_node().to_sexp()
            );
            let got: Vec<String> = call_names(path, src, &[])
                .into_iter()
                .map(|n| n.split_once(':').unwrap().1.to_string())
                .collect();
            assert_eq!(&got, expected, "{src:?}: {}", tree.root_node().to_sexp());
        }
    }

    #[test]
    fn calls_skips_references_annotations_enum_entries_and_non_names() {
        check_calls(
            "a.kt",
            &[
                ("fun g() { ::foo }\n", &[]),
                ("fun g() { Foo::bar }\n", &[]),
                ("fun g() { a::b }\n", &[]),
                ("fun g() { { }() }\n", &[]),
                ("fun g() { h[0]() }\n", &[]),
                ("fun g() { (f)() }\n", &[]),
                ("fun g() { fun() { }() }\n", &[]),
                ("fun g() { a + b }\n", &[]),
                ("fun g() { a[i] }\n", &[]),
                ("fun g() { a in b }\n", &[]),
                ("class C {\n fun g() { this() }\n}\n", &[]),
                ("@Foo(1) class E\n", &[]),
                ("@file:Foo(1)\nclass E\n", &[]),
                ("enum class F {\n A(1)\n}\n", &[]),
                ("class D(n: Int) {\n constructor() : this(1)\n}\n", &[]),
                ("class D : A {\n constructor() : super()\n}\n", &[]),
                ("val l by lazy { 1 }\n", &["lazy"]),
            ],
        );
    }

    #[test]
    fn calls_skip_comments_between_the_parts() {
        check_calls(
            "a.kt",
            &[
                ("fun g() { a /* c */ to b }\n", &["to"]),
                ("fun g() { a. /* c */ b() }\n", &["b"]),
                ("fun g() {\n a.\n // c\n b()\n}\n", &["b"]),
            ],
        );
    }

    #[test]
    fn calls_picks_more_shapes() {
        check_calls(
            "a.kt",
            &[
                ("fun g() { this.f() }\n", &["f"]),
                ("fun g() { a.b<T>() }\n", &["b"]),
                ("fun g() { a?.let { } }\n", &["let"]),
                ("fun g() { super@Outer.f() }\n", &["f"]),
                ("fun g() { a?.b?.c() }\n", &["c"]),
                ("fun g() { f(g()) }\n", &["f", "g"]),
                ("fun g() { a to b to c }\n", &["to", "to"]),
                ("class B : A(g()), I by h()\n", &["A", "g", "h"]),
                ("val o = object : Base(g()) {}\n", &["Base", "g"]),
                ("class B : @Ann A(1)\n", &["A"]),
                ("class B : p.q.A.Inner(1)\n", &["Inner"]),
                ("fun g() { run lbl@{ } }\n", &["run"]),
                (
                    "enum class F {\n A(1) {\n override fun f() = g()\n };\n}\n",
                    &["g"],
                ),
                ("fun g() { `my fun`() }\n", &["`my fun`"]),
            ],
        );
    }

    #[test]
    fn calls_picks_generic_calls_the_grammar_reads_as_comparisons() {
        check_calls(
            "a.kt",
            &[
                ("fun g() { foo<T>(1) }\n", &["foo"]),
                ("fun g() { foo<T>(x) }\n", &["foo"]),
                ("val y = foo<Int>(1)\n", &["foo"]),
                ("fun g() {\n return foo<T>(1)\n}\n", &["foo"]),
                ("fun g() { h(foo<T>(1)) }\n", &["h", "foo"]),
                ("fun g() { a.b<T>(1) }\n", &["b"]),
                ("fun g() { a?.b<T>(x) }\n", &["b"]),
                ("fun g() { foo<pkg.T>(1) }\n", &["foo"]),
                ("fun g() { foo<T> { } }\n", &["foo"]),
                ("fun g() { !foo<T>(1) }\n", &["foo"]),
                ("fun g() { -foo<T>(1) }\n", &["foo"]),
                ("fun g() { ! /* c */ foo<T>(1) }\n", &["foo"]),
                ("fun g() { foo<pkg.sub.T>(1) }\n", &["foo"]),
                ("fun g() { foo<T>(1) == 2 }\n", &["foo"]),
                ("fun g() { foo<T>(1).bar() }\n", &["foo", "bar"]),
                ("fun g() { a. /* c */ b<T>(1) }\n", &["b"]),
            ],
        );
    }

    /// Generic calls the grammar already reads as `call_expression` (the
    /// contrast to the comparison-shaped ones above).
    #[test]
    fn calls_picks_generic_calls_read_as_call_expressions() {
        check_calls(
            "a.kt",
            &[
                ("fun g() { foo<T>() }\n", &["foo"]),
                ("fun g() { foo<A, B>(1) }\n", &["foo"]),
                ("fun g() { foo<List<A>>(1) }\n", &["foo"]),
                ("fun g() { foo<T>(a = 1) }\n", &["foo"]),
            ],
        );
    }

    #[test]
    fn calls_generic_shapes_go_through_the_comparison_branch() {
        for src in ["fun g() { foo<T> { } }\n", "fun g() { !foo<T>(1) }\n"] {
            let tree = PARSER.with(|p| p.borrow_mut().parse(src, None)).unwrap();
            let sexp = tree.root_node().to_sexp();
            assert!(sexp.contains("binary_expression"), "{sexp}");
            assert!(!sexp.contains("call_expression"), "{sexp}");
        }
        check_calls("a.kt", &[("fun g() { foo<T> { } }\n", &["foo"])]);
    }

    #[test]
    fn calls_does_not_pick_comparisons() {
        check_calls(
            "a.kt",
            &[
                ("fun g() { a < b }\n", &[]),
                ("fun g() { a > b }\n", &[]),
                ("fun g() { a < b && c > d }\n", &[]),
                ("fun g() { (a < b) > (c) }\n", &[]),
                ("fun g() { if (a < b && c > (d)) {} }\n", &[]),
                ("fun g() { x < y >= (z) }\n", &[]),
                ("fun g() { a < (b) > (c) }\n", &[]),
                ("fun g() { 1 < 2 > (3) }\n", &[]),
                ("fun g() { a < b?.c > (d) }\n", &[]),
                ("fun g() { x < y > z }\n", &[]),
            ],
        );
    }

    #[test]
    fn calls_in_kts_pick_gradle_dsl_names() {
        check_calls(
            "build.gradle.kts",
            &[
                (
                    "plugins { id(\"x\"); kotlin(\"jvm\") version \"1.9\" }\n",
                    &["plugins", "id", "kotlin", "version"],
                ),
                (
                    "tasks.named(\"x\").configure { }\n",
                    &["named", "configure"],
                ),
            ],
        );
    }
    #[test]
    fn calls_picks_only_the_inner_call_of_a_called_call() {
        let src = "fun g() {\n f()()\n}\n";
        assert_eq!(call_names("a.kt", src, &[]), ["2:f"]);
    }

    #[test]
    fn calls_are_limited_to_the_wanted_lines() {
        let src = "fun g() {\n a()\n b()\n c()\n}\n";
        assert_eq!(call_names("a.kt", src, &[3]), ["3:b"]);
    }

    #[test]
    fn calls_in_a_multiline_chain() {
        let src = "fun g() {\n xs\n  .map { it }\n  .filter { it }\n  .toList()\n}\n";
        assert_eq!(
            call_names("a.kt", src, &[]),
            ["3:map", "4:filter", "5:toList"]
        );
        assert_eq!(call_names("a.kt", src, &[4]), ["4:filter"]);
    }

    #[test]
    fn calls_columns_count_unicode_scalar_values() {
        let src = "fun g() {\n val s = \"日本😀\"; f()\n}\n";
        let sites = crate::call_sites("a.kt", src.as_bytes(), &[2].into_iter().collect());
        assert_eq!(sites.len(), 1);
        assert_eq!((sites[0].start, sites[0].end), (16, 17));
    }

    #[test]
    fn calls_in_kts_pick_only_register_of_tasks_register() {
        let src = "tasks.register(\"x\") { }\n";
        assert_eq!(call_names("build.gradle.kts", src, &[]), ["1:register"]);
    }

    #[test]
    fn calls_outside_an_error_are_picked_and_inside_are_not() {
        let src = "fun g() { f() }\nval y = k() ?: }\n";
        let tree = PARSER.with(|p| p.borrow_mut().parse(src, None)).unwrap();
        let sexp = tree.root_node().to_sexp();
        let error = sexp.find("(ERROR").expect(&sexp);
        assert!(sexp[error..].contains("call_expression"), "{sexp}");
        assert_eq!(call_names("a.kt", src, &[]), ["1:f"], "{sexp}");
    }

    #[test]
    fn kotlin_reads_calls_by_its_lowercase_extensions_only() {
        assert!(crate::reads_calls("a.kt"));
        assert!(crate::reads_calls("build.gradle.kts"));
        assert!(!crate::reads_calls("a.KT"));
        assert!(!crate::reads_calls("a.ktm"));
    }
}
