//! Rust declaration extraction via `tree-sitter-rust`.
//!
//! `.rs` (case-sensitive, like Go — see [`crate::language_for`]).
//!
//! ## Unit boundaries
//!
//! Every top-level node of `source_file` is classified by [`classify_item`]
//! into one of five shapes, tracked by [`TopItem`]:
//! - **header-ish**: an inner doc comment (`//!`), an inner attribute
//!   (`#![...]`), or an `extern_crate_declaration` — these only ever affect
//!   where the header/a mod's head unit *ends*, never produce a unit of
//!   their own, regardless of position.
//! - **use**: a `use_declaration` — header-ish (folded, no unit of its own)
//!   while it precedes the scope's first real unit; a *late* one (after the
//!   first unit) becomes its own [`DeclKind::Use`] unit instead — see
//!   "Uses" below.
//! - **bodyless mod**: `mod foo;` (no body) — same leading/late split as
//!   `use`, becoming its own [`DeclKind::Mod`] unit only when late.
//! - **skip**: an outer attribute (`#[...]`), an outer doc comment (`///`),
//!   a plain comment, an `empty_statement` (a stray `;`), or anything else
//!   this module doesn't turn into a unit — never produces a unit, at any
//!   position, and never affects a header/head's end either. Its lines
//!   simply ride along into whatever unit follows (or, if last, get
//!   absorbed by whatever precedes), same as a leading comment in Go/
//!   TypeScript.
//! - **unit**: everything intrinsically declaration-shaped — a function,
//!   struct/union, enum, trait (kept whole, never split — see "Impls and
//!   traits" below), type alias, const, static, impl (split into head plus
//!   methods), inline `mod { ... }` (split, recursively — see "Mods"
//!   below), `macro_rules!` definition, a top-level macro-invocation item
//!   (`thread_local! { ... }`, or `include!("x");` wrapped in an
//!   `expression_statement`), or `extern "C" { ... }` (kept whole, one
//!   [`DeclKind::Mod`] unit, its body never inspected). These are unit-
//!   producing *regardless of position* — unlike `use`/bodyless `mod`,
//!   there's no leading-vs-late distinction for them.
//!
//! This same five-way classification and the "last header-ish node before
//! the first unit" search ([`classify_scope`]) are shared by the crate-
//! level header *and* every nested inline mod's head unit (see "Mods"
//! below) — the crate root just happens to be the one caller that feeds
//! the result into [`partition::HeaderSpec`] instead of a [`RawUnit`] of
//! its own. A header-ish node can share its own source line with the
//! scope's first real unit (`use a; fn f() {}`); left alone, the
//! header/head's own end-candidate line would then be `>=` that unit's
//! own start line, which [`partition::build_decls`] treats as an inverted
//! range. [`partition::clamp_header_end`] (shared with
//! [`typescript`](crate::typescript)) clamps it down to just before the
//! unit's own start instead, so the shared line rides along as part of
//! the unit — for a mod's own head this means the head can end up no
//! wider than the `mod foo {` line itself (`mod m {\n    use a; fn f() {}\n}`
//! → head `mod:m` on line 1 alone, `func:m::f` starting line 2); when the
//! first inner unit instead starts on the *very same* line as `mod foo {`
//! (a one-liner, or `mod m { fn f() {}\n    fn g() {}\n}`), the clamp still
//! fires the same way, but [`partition::merge_same_line`] (see "Same-line
//! join" below) then folds that first inner unit straight back into the
//! head anyway, since it now starts on/before the head's own (clamped) end.
//!
//! Every node-line computation in this module goes through
//! [`partition::end_line`], not a plain `end_position().row + 1` — see its
//! own doc for why: `tree-sitter-rust`'s `///`/`//!` line comment reports
//! an end position on the row *after* its content (its own `doc_comment`
//! child's span deliberately includes the trailing newline), and a naive
//! `+ 1` would make a header/head/unit swallow a line it never touched.
//!
//! ## Uses
//!
//! A run of consecutive `use` units — interrupted only by skip-classified
//! content (comments, attributes, a stray `;`), never by another real
//! item — merges into one [`DeclKind::Use`] unit, named after the *first*
//! use's `argument` field text (whitespace-collapsed via [`partition::collapse_ws`],
//! e.g. `std::fmt`, `std::{fmt, io}`). This merge happens inline, as
//! [`classify_scope`] walks a scope's own items in order, tracking whether
//! the most recently pushed unit is a late `use` produced by *this very
//! loop iteration* — not merely a `use` that happens to be the last thing
//! flattened in from a nested mod's own [`TopItem::Unit`]. That
//! distinction matters: without it, `mod m { fn f() {} use x; } use y;`
//! would wrongly merge `m`'s own trailing `use x;` with the outer `use y;`
//! that follows the mod, even though they're in different scopes and
//! nowhere near merge-adjacent in the source. Tracking same-scope-ness
//! directly in the loop (reset on every other kind of unit, left alone on
//! skip-classified content) is what keeps the merge scoped correctly
//! without an extra pass.
//!
//! ## Impls and traits
//!
//! A `trait_item` is always a single whole unit ([`DeclKind::Trait`]) —
//! unlike a class in TypeScript, a trait's own methods are never split out
//! (they're usually just signatures anyway).
//!
//! An `impl_item` splits into a head unit ([`DeclKind::Impl`]) plus one
//! [`DeclKind::Method`] unit per `function_item` in its body
//! ([`build_impl_units`]), the same head/method split
//! [`typescript`](crate::typescript) uses for a class: the head ends at the
//! last `const_item`/`type_item` member before the first method (an
//! attribute/comment/macro-invocation member does *not* extend the head —
//! it rides along into the method that follows, same as everywhere else),
//! or the body's opening `{` if there's no such member; the *last* method
//! always owns the impl's own closing `}`. An impl with no methods at all
//! is a single unit, same as an empty trait/class.
//!
//! An impl's own name is built from its `trait` and `type` fields' own
//! (whitespace-collapsed, via [`partition::collapse_ws`]) text — not a raw byte span
//! from `impl` through `type`, which would swallow any comment sitting in
//! between (`impl /* c */ Foo` must name as `Foo`, not `/* c */ Foo`):
//! `Trait for Type` for a trait impl, or just `Type` for an inherent one.
//! A negative impl's `!` (`impl !Send for Foo`) is detected separately —
//! it's a bare anonymous token, a direct child of the `impl_item` between
//! `impl`/`impl<...>` and the `trait` field, never part of that field's
//! own text — and prepended: `!Trait for Type`. A leading `unsafe` is
//! naturally excluded either way, since it isn't part of either field.
//! Generic arguments are kept as written (`From<io::Error> for Error`),
//! since they're often the only thing distinguishing two impls of the
//! same trait for the same type; `impl<T>`'s own parameter list and any
//! `where` clause are excluded, since neither field's text includes them.
//! `name_span` points at the `type` field itself (the Self type, present
//! either way) when it's single-line. A method's name reuses the impl's
//! own `type`/`trait` field text (each collapsed the same way, but
//! computed independently of the head's own name string — so a method's
//! owner text never carries a `!`): `Type::method` for an inherent impl,
//! `<Type as Trait>::method` for a trait impl.
//!
//! ## Mods
//!
//! A bodyless `mod foo;` is a single [`DeclKind::Mod`] unit (key
//! `mod:foo`) when it's not folded into a header/head (see "Unit
//! boundaries" above). An inline `mod foo { ... }` instead splits like an
//! impl ([`build_mod_units`]): a head unit through the last header-ish
//! member of its body (in practice a leading `use super::*;` or an inner
//! attribute — the exact same [`classify_scope`] search the crate header
//! itself uses, just with the body's opening `{` line as the fallback
//! instead of Go/TypeScript's "leading blank run" rule, since a head unit
//! is an ordinary [`RawUnit`], not something [`partition::build_decls`]
//! gives its own special no-header treatment), then every item inside
//! partitioned recursively by these exact same rules — including nested
//! impls, nested mods, and uses. An inline mod with no inner units (either
//! genuinely empty, or containing only leading uses/attributes that all
//! got folded into what would have been the head) collapses to a single
//! unit, same as an impl with no methods.
//!
//! Every name and key produced *inside* a mod (including the mod's own
//! head, for a nested mod) is prefixed with `outer::`, accumulating one
//! level at a time: [`classify_scope`] and every `classify_*`/`build_*`
//! helper thread a `prefix: &str` straight through and prepend it to
//! whatever name they'd have produced unprefixed, so `mod outer { mod
//! inner { fn f() {} } }` yields keys `mod:outer`, `mod:outer::inner`,
//! `func:outer::inner::f` — the prefix always sits in front of the
//! *entire* name, including a method's leading `<Type as Trait>` (e.g.
//! `method:tests::<Foo as Display>::fmt`), not spliced into the middle of
//! it.
//!
//! `extern "C" { ... }` (`foreign_mod_item`) is unlike a mod in every other
//! way: it's always exactly one unit, its body is never inspected (so an
//! `fn` inside it never becomes its own [`DeclKind::Method`]/[`DeclKind::Func`]
//! unit), and its name is simply the `extern_modifier`'s own source text
//! (`extern "C"`, or bare `extern` with no ABI string).
//!
//! ## Macro statements
//!
//! A top-level macro-invocation `Stmt`'s `name`/`key` fold in a leading
//! argument when [`macro_stmt_arg`] recognizes one in the macro's own
//! token tree — its first real token (right after the opening delimiter)
//! is a non-keyword identifier, a path built from one (`a::b`, the whole
//! path — a lone identifier is just a path of length one), or a string
//! literal; anything else (a keyword, some other literal, an empty
//! invocation, ...) leaves `name`/`key` exactly `<macro>!`/`stmt:<macro>!`,
//! same as before this existed. Only the very *first* argument is ever
//! looked at — `impl_from!(IoError, io::Error)` keys as
//! `stmt:impl_from!:IoError`, ignoring `io::Error` entirely — since that's
//! the one token position most macros of this shape (`define_id!(Foo)`,
//! `assert_impl_all!(Foo: Send, Sync)`) use for the identity that actually
//! distinguishes one invocation from another. With an argument: `name` is
//! `<macro>! <arg>` (a string literal argument keeps its quotes,
//! `include_proto! "helloworld"`, the same way
//! [`typescript`](crate::typescript)'s own `Stmt` naming keeps a string
//! argument's quotes: `describe('x', ...)` → `describe 'x'`) and `key` is
//! `stmt:<macro>!:<arg>` (quotes stripped). [`RUST_KEYWORDS`] excludes
//! Rust's strict and reserved keywords from ever counting as an
//! identifier argument — `thread_local! { static FOO: ... }` and
//! `bitflags! { pub struct F ... }` both key as just `stmt:thread_local!`/
//! `stmt:bitflags!`, since `static`/`pub` are keywords, not arguments. A
//! raw identifier (`r#type`) is kept exactly as written, since it's a
//! perfectly ordinary (if unusually spelled) identifier as far as this is
//! concerned.
//!
//! A path argument's first segment can be `self`/`crate`/`super`, or the
//! whole thing can start with a leading `::` ([`macro_path_arg`]), but
//! only when what follows actually makes it a *path*: `crate::x`,
//! `super::x::y`, and `::a::b` (kept exactly as written, leading `::`
//! included) all count, but bare `self`/`Self`/`crate`/`super` alone —
//! nothing after them — still don't, same as any other lone keyword. Once
//! a path is under way, a keyword segment never truncates it early:
//! `a::self` keeps going to `a::self`, not just `a`. A comment sitting
//! before the first token, or between a path's own segments, is skipped
//! over the same way it is everywhere else in this module
//! ([`next_token_sibling`]) — `foo!(/* c */ a)` still sees `a`. A macro
//! path written with stray whitespace (`a :: b ! (x);`) is normalized by
//! stripping it entirely before building `name`/`key`, since none of it
//! is ever meaningful — `stmt:a::b!:x`, not `stmt:a ::  b!:x`.
//!
//! A string literal argument can carry any of Rust's string prefixes
//! (`b"..."`, `c"..."`, `r"..."`, `r#"..."#`, `br"..."`, ... —
//! [`string_literal_arg`]) — `key_part` is just its content (prefix,
//! quotes, and any raw-string hashes stripped, but not otherwise
//! unescaped), `name_part` keeps the literal exactly as written. An empty
//! content (`foo!("")`) is treated as no argument at all, same as a
//! keyword. So is one whose raw text contains an actual newline byte —
//! whether the content directly embeds one or a trailing `\` continues it
//! onto the next physical line — specifically *because* `name`/`key` must
//! never contain a newline themselves; an escaped `\n` written as two
//! ordinary source characters (backslash, then `n`) isn't a real newline
//! byte and so isn't affected by this at all.
//!
//! ## Same-line join
//!
//! A unit that would start on the same source line as the previous unit's
//! own syntactic end (`struct A; struct B;` on one line, or a whole impl
//! packed onto one line) folds into that previous unit instead of creating
//! a zero-width or overlapping range — required by
//! [`partition::build_decls`]. [`partition::merge_same_line`] implements
//! this once, shared with [`typescript`](crate::typescript) (see its own
//! doc). This runs exactly once, over the fully flattened, already-recursed
//! top-level unit list — a same-line collision that spans a mod boundary
//! (`mod a { fn f() {} }fn g() {}` all on one line) is still caught
//! correctly, since by the time this pass runs, mod `a`'s own last unit
//! has already been fixed up to own the mod's closing `}` (whatever source
//! line that's on).
use std::cell::RefCell;

use tree_sitter::{Node, Parser};

use crate::partition::{
    self, HeaderSpec, RawUnit, UnitSpec, clamp_header_end, collapse_ws, end_line, field,
    find_child_kind, maybe_span, merge_same_line, start_line, text,
};
use crate::{Decl, DeclKind, ParseError};

thread_local! {
    /// `tree_sitter::Parser` is not `Send`, so each thread gets its own,
    /// built once and reused rather than reconstructed per call (see
    /// [`go::PARSER`](crate::go)).
    static PARSER: RefCell<Parser> = RefCell::new(new_parser());
}

fn new_parser() -> Parser {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_rust::LANGUAGE.into())
        .expect("tree-sitter-rust grammar failed to load");
    parser
}

/// The identifier naming what a Rust `call_expression` or `macro_invocation`
/// calls (docs/design.md §72): `f` of `f()` (also the tuple struct `Foo(1)`),
/// `c` of `a::b::c()` and `<T as Tr>::c()`, `b` of `a.b()`, the same names
/// through a turbofish (`f::<T>()`, `a.b::<T>()`, read one level only), and
/// `m` of `m!(..)` / `a::m!(..)`. A callee that is a parenthesized expression,
/// closure, index or call, a tuple field (`t.0()`), or a path whose last
/// segment is `super` (`a::super()`) is not named. Never recurses.
fn rust_call_name(node: Node) -> Option<Node> {
    match node.kind() {
        "call_expression" => {
            let mut callee = node.child_by_field_name("function")?;
            if callee.kind() == "generic_function" {
                callee = callee.child_by_field_name("function")?;
            }
            callee_name(callee)
        }
        "macro_invocation" => {
            let mac = node.child_by_field_name("macro")?;
            match mac.kind() {
                "identifier" => Some(mac),
                "scoped_identifier" => mac
                    .child_by_field_name("name")
                    .filter(|n| n.kind() == "identifier"),
                _ => None,
            }
        }
        _ => None,
    }
}

/// The name in a Rust callee path or field access (see [`rust_call_name`]).
fn callee_name(callee: Node) -> Option<Node> {
    match callee.kind() {
        "identifier" => Some(callee),
        "scoped_identifier" => callee
            .child_by_field_name("name")
            .filter(|n| n.kind() == "identifier"),
        "field_expression" => callee
            .child_by_field_name("field")
            .filter(|n| n.kind() == "field_identifier"),
        _ => None,
    }
}

/// [`crate::Language`] implementation for Rust, backed by
/// `tree-sitter-rust`.
pub struct RustLanguage;

impl crate::Language for RustLanguage {
    fn grammar(&self) -> Option<tree_sitter::Language> {
        Some(tree_sitter_rust::LANGUAGE.into())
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
            rust_call_name,
        )
    }

    fn decls(&self, src: &[u8]) -> Result<Vec<Decl>, ParseError> {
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
        let (header_end, raw_units) = classify_scope(&children, src, "", 0)?;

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
}

/// A sibling node in a flat item list (`source_file`'s children, or an
/// inline mod's body), classified but not yet resolved against its
/// position relative to the scope's first real unit — see this module's
/// doc.
enum TopItem<'a> {
    /// An inner doc comment (`//!`), an inner attribute (`#![...]`), or an
    /// `extern_crate_declaration`: affects where a header/head ends when
    /// leading; never produces a unit of its own, at any position.
    HeaderIsh(Node<'a>),
    /// A `use_declaration`: header-ish (folded) while leading, its own
    /// [`DeclKind::Use`] unit when late — see [`classify_scope`].
    Use(Node<'a>),
    /// A bodyless `mod foo;`: same leading/late split as [`Use`](TopItem::Use),
    /// producing a [`DeclKind::Mod`] unit only when late. Carries the
    /// already-extracted (unprefixed) name.
    BodylessMod(Node<'a>, String),
    /// An outer attribute/doc comment, a plain comment, a stray `;`, or
    /// anything else this module doesn't turn into a unit — never a unit,
    /// never header-ish, at any position.
    Skip,
    /// One or more units contributed by this single item (more than one
    /// only for an impl or an inline mod: head plus members).
    Unit(Vec<RawUnit>),
}

fn classify_item<'a>(
    node: Node<'a>,
    src: &[u8],
    prefix: &str,
    depth: usize,
) -> Result<TopItem<'a>, ParseError> {
    match node.kind() {
        "line_comment" | "block_comment" => Ok(if field(node, "inner").is_some() {
            TopItem::HeaderIsh(node)
        } else {
            TopItem::Skip
        }),
        "inner_attribute_item" => Ok(TopItem::HeaderIsh(node)),
        "attribute_item" => Ok(TopItem::Skip),
        "extern_crate_declaration" => Ok(TopItem::HeaderIsh(node)),
        "use_declaration" => Ok(TopItem::Use(node)),
        "mod_item" => match field(node, "body") {
            None => {
                let name_node = field(node, "name").ok_or(ParseError)?;
                Ok(TopItem::BodylessMod(node, text(name_node, src)?))
            }
            Some(_) => Ok(TopItem::Unit(build_mod_units(node, prefix, src, depth)?)),
        },
        "function_item" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Func,
            "func",
            prefix,
            src,
        )?])),
        "struct_item" | "union_item" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Struct,
            "struct",
            prefix,
            src,
        )?])),
        "enum_item" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Enum,
            "enum",
            prefix,
            src,
        )?])),
        "trait_item" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Trait,
            "trait",
            prefix,
            src,
        )?])),
        "type_item" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Type,
            "type",
            prefix,
            src,
        )?])),
        "const_item" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Const,
            "const",
            prefix,
            src,
        )?])),
        "static_item" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Var,
            "var",
            prefix,
            src,
        )?])),
        "impl_item" => Ok(TopItem::Unit(build_impl_units(node, prefix, src)?)),
        "macro_definition" => Ok(TopItem::Unit(vec![classify_named(
            node,
            DeclKind::Macro,
            "macro",
            prefix,
            src,
        )?])),
        "macro_invocation" => Ok(TopItem::Unit(vec![classify_macro_stmt(
            node, node, prefix, src,
        )?])),
        "expression_statement" => match node.named_child(0) {
            Some(inner) if inner.kind() == "macro_invocation" => {
                Ok(TopItem::Unit(vec![classify_macro_stmt(
                    inner, node, prefix, src,
                )?]))
            }
            _ => Ok(TopItem::Skip),
        },
        "foreign_mod_item" => Ok(TopItem::Unit(vec![classify_foreign_mod(
            node, prefix, src,
        )?])),
        // A stray `;` (`empty_statement`), or any other top-level shape
        // this module doesn't recognize: rides along like a comment,
        // deliberately not a `ParseError` — see this module's doc.
        _ => Ok(TopItem::Skip),
    }
}

/// The classification recurses once per nesting level of inline `mod`s,
/// which is a handful in real code. Anything deeper is not a file worth
/// splitting (and would eat the stack), so it is a [`ParseError`] (the same
/// limit as the other splitters). The top-level list of siblings
/// is level 0 (docs/design.md, "構文木のたどり方（スタック）", #504).
const MAX_NESTING: usize = 100;

/// Classifies a flat list of sibling nodes — `source_file`'s own children,
/// or an inline mod's body's children — into a header/head end candidate
/// plus the scope's own flattened, use-merged unit list. Shared by the
/// crate root (whose caller feeds the result into
/// [`partition::HeaderSpec`]) and every inline mod ([`build_mod_units`]).
///
/// A `use`/bodyless-`mod` item folds into the header/head (no unit of its
/// own) while it precedes the scope's first genuinely unit-producing item;
/// one at or after that point instead becomes its own unit — merged with
/// an immediately preceding run of the same, per this module's doc
/// ("Uses"). [`partition::clamp_header_end`] then clamps the candidate
/// down if it would reach at or past the first unit's own start line (a
/// header-ish node sharing that line, e.g. `use a; fn f() {}`).
fn classify_scope<'a>(
    nodes: &[Node<'a>],
    src: &[u8],
    prefix: &str,
    depth: usize,
) -> Result<(Option<u32>, Vec<RawUnit>), ParseError> {
    if depth >= MAX_NESTING {
        return Err(ParseError);
    }
    let mut items = Vec::with_capacity(nodes.len());
    for &node in nodes {
        items.push(classify_item(node, src, prefix, depth)?);
    }

    let first_unit_idx = items.iter().position(|it| matches!(it, TopItem::Unit(_)));
    let header_end_candidate = first_unit_idx.and_then(|fi| {
        items[..fi].iter().rev().find_map(|it| match it {
            TopItem::HeaderIsh(node) => Some(end_line(*node)),
            TopItem::Use(node) => Some(end_line(*node)),
            TopItem::BodylessMod(node, _) => Some(end_line(*node)),
            _ => None,
        })
    });

    let mut raw_units: Vec<RawUnit> = Vec::new();
    // Whether the most recently pushed entry in `raw_units` is a late
    // `use` produced directly by *this* scope's own loop iteration below —
    // as opposed to one merely flattened in from a nested mod's own
    // `Unit` (that mod's own last inner unit could itself be a `use`).
    // Only a same-scope entry is eligible to absorb the next late `use`;
    // see this module's doc ("Uses") for why a global/kind-only check
    // would wrongly merge across a mod boundary.
    let mut prev_is_scope_use = false;
    for (i, item) in items.into_iter().enumerate() {
        let is_late = first_unit_idx.is_some_and(|fi| i > fi);
        match item {
            TopItem::Unit(units) => {
                raw_units.extend(units);
                prev_is_scope_use = false;
            }
            TopItem::Use(node) if is_late => {
                let unit = make_use_unit(node, prefix, src)?;
                if prev_is_scope_use && let Some(prev) = raw_units.last_mut() {
                    prev.syntactic_end = prev.syntactic_end.max(unit.syntactic_end);
                } else {
                    raw_units.push(unit);
                }
                prev_is_scope_use = true;
            }
            TopItem::BodylessMod(node, name) if is_late => {
                raw_units.push(make_bodyless_mod_unit(node, &name, prefix, src));
                prev_is_scope_use = false;
            }
            // Leading use/bodyless-mod (folded into the header/head), any
            // HeaderIsh node, or Skip: never a unit of its own, and never
            // interrupts a run of late uses — a comment/attribute between
            // two late uses still lets them merge (`prev_is_scope_use` is
            // simply left as it was).
            _ => {}
        }
    }

    let header_end =
        header_end_candidate.and_then(|end| clamp_header_end(end, raw_units[0].start_line));

    Ok((header_end, raw_units))
}

/// The shared shape of a function, struct/union, enum, trait, type, const,
/// static, and `macro_rules!` definition: a single unit named after the
/// node's own `name` field (always an `identifier`/`type_identifier`,
/// never itself multi-line).
fn classify_named(
    node: Node,
    kind: DeclKind,
    key_prefix: &str,
    prefix: &str,
    src: &[u8],
) -> Result<RawUnit, ParseError> {
    let name_node = field(node, "name").ok_or(ParseError)?;
    let name = format!("{prefix}{}", text(name_node, src)?);
    let key = format!("{key_prefix}:{name}");
    Ok(RawUnit::simple(
        kind,
        name,
        key,
        maybe_span(name_node, src),
        node,
    ))
}

/// A top-level macro-invocation item: `thread_local! { ... }`/`lazy_static!
/// { ... }` (a bare `macro_invocation`, `call` itself), or `include!("x");`
/// (a `macro_invocation` wrapped in an `expression_statement`, `pos` — the
/// trailing `;` then belongs to the unit too). `name`/`key` use the
/// macro's own path text (`a::b` for `a::b!(...)`) plus a trailing `!`.
/// `name_span` is always `None`: unlike a function/struct/etc., there's no
/// single name-shaped node here to point at — the macro path plus its own
/// `!` is a call site, not a declaration's name. When the macro's own
/// token tree leads with an argument [`macro_stmt_arg`] recognizes (see
/// this module's doc, "Macro statements"), that argument is folded into
/// both `name` and `key`: `name` is `<macro>! <arg>` (a string literal
/// argument keeps its quotes here, e.g. `include_proto! "helloworld"`,
/// the same way [`typescript`](crate::typescript)'s own `Stmt` naming
/// keeps a string argument's quotes for `describe('x', ...)` →
/// `describe 'x'`), `key` is `stmt:<macro>!:<arg>` (quotes stripped).
/// With no such argument, both stay exactly `<macro>!`, same as before.
fn classify_macro_stmt(
    call: Node,
    pos: Node,
    prefix: &str,
    src: &[u8],
) -> Result<RawUnit, ParseError> {
    let macro_node = field(call, "macro").ok_or(ParseError)?;
    // A macro path (`a::b`) never legitimately contains meaningful
    // whitespace — any that's there (`a :: b`) is purely cosmetic, so
    // stripping it all is safe and keeps the key/name stable regardless
    // of how it's formatted (see this module's doc, "Macro statements").
    let macro_text: String = text(macro_node, src)?
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let (unprefixed_name, unprefixed_key) = match macro_stmt_arg(call, src)? {
        Some((key_arg, name_arg)) => (
            format!("{macro_text}! {name_arg}"),
            format!("{macro_text}!:{key_arg}"),
        ),
        None => (format!("{macro_text}!"), format!("{macro_text}!")),
    };
    let name = format!("{prefix}{unprefixed_name}");
    let key = format!("stmt:{prefix}{unprefixed_key}");
    Ok(RawUnit::simple(DeclKind::Stmt, name, key, None, pos))
}

/// Rust's strict + reserved keywords (2021 edition plus a couple of
/// edition-agnostic reserved words), checked by text against a bare
/// (unpathed) `token_tree` first token that comes through with
/// `identifier`'s own node kind. In practice this list is only
/// load-bearing for `Self`: every other keyword here gets its own
/// distinct token kind inside a `token_tree` (`static`, `pub`, `let`,
/// ... — see this module's doc, "Macro statements"), so checking `kind()
/// == "identifier"` already excludes them; `Self` is the one word the
/// tokenizer doesn't special-case that way. `self`/`crate`/`super` *are*
/// each given their own token kind (`"self"`/`"crate"`/`"super"`, not
/// `"identifier"`) and so never reach this text check at all — they're
/// excluded by [`macro_path_arg`]'s own kind check instead, which is also
/// what lets them count as a path *start* when they're not standing
/// alone. Kept complete anyway as a defense-in-depth check rather than
/// relying on that grammar detail holding for every keyword forever.
const RUST_KEYWORDS: &[&str] = &[
    "as", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern", "false", "fn",
    "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref",
    "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe",
    "use", "where", "while", "async", "await", "abstract", "become", "box", "do", "final", "macro",
    "override", "priv", "try", "typeof", "unsized", "virtual", "yield", "gen",
];

/// A top-level macro-invocation `Stmt`'s leading argument, if its token
/// tree's first real token (skipping the opening delimiter and any
/// leading comments — see [`next_token_sibling`]) is one of: a path
/// ([`macro_path_arg`] — a non-keyword identifier, `self`/`crate`/`super`,
/// or a leading `::`, each only when what follows makes it a genuine
/// path — see that function's own doc), or a string literal
/// ([`string_literal_arg`]). Anything else (a keyword standing alone, a
/// literal other than a string, an empty token tree, ...) returns `None`
/// — see this module's doc ("Macro statements") for the worked examples
/// this implements. Returns `(key_part, name_part)`: identical for a
/// path, but a string literal's `key_part` has its prefix/quotes/hashes
/// stripped while `name_part` keeps the literal exactly as written.
fn macro_stmt_arg(call: Node, src: &[u8]) -> Result<Option<(String, String)>, ParseError> {
    let Some(tree_node) = find_child_kind(call, "token_tree") else {
        return Ok(None);
    };
    // `child(0)` is always the token tree's own opening delimiter.
    let Some(opening) = tree_node.child(0) else {
        return Ok(None);
    };
    let Some(first) = next_token_sibling(opening) else {
        return Ok(None);
    };

    if matches!(first.kind(), "string_literal" | "raw_string_literal") {
        return string_literal_arg(first, src);
    }

    Ok(macro_path_arg(first, src)?.map(|p| (p.clone(), p)))
}

/// The grammar node kinds a `token_tree` uses for one path segment: a
/// plain `identifier` (this also covers `Self` and a raw identifier like
/// `r#type`, kept exactly as written — see this module's doc), or one of
/// the three path-starting words the grammar *does* give their own kind,
/// `self`/`crate`/`super`.
fn is_path_segment_kind(kind: &str) -> bool {
    matches!(kind, "identifier" | "self" | "crate" | "super")
}

/// The next sibling of `node` within a `token_tree`, skipping over any
/// comment in between — used both to find the tree's first real token
/// (`foo!(/* c */ a)` sees `a`) and to walk a path's `:: segment` pairs.
fn next_token_sibling(node: Node) -> Option<Node> {
    let mut cur = node.next_sibling()?;
    while matches!(cur.kind(), "line_comment" | "block_comment") {
        cur = cur.next_sibling()?;
    }
    Some(cur)
}

/// A path argument starting at `first` — the token tree's first real
/// token, already known not to be a string literal. `first` itself may be
/// a leading `::` (`::a::b`) or a path-segment-shaped node
/// ([`is_path_segment_kind`]); anything else isn't a path at all and
/// returns `None`. The path is built by walking `:: segment` pairs
/// ([`next_token_sibling`]) for as long as they keep matching — a keyword
/// segment (`self`, `Self`, `crate`, `super`, ...) never *stops* this walk
/// once it's under way (`a::self` keeps going to yield `a::self`, not just
/// `a`), it only disqualifies a *lone* first segment with nothing after
/// it: `self`/`Self`/`crate`/`super` alone, or any other
/// [`RUST_KEYWORDS`] word alone, is excluded, but a leading `::` with a
/// real segment after it is never lone (it's always at least `::x`, kept
/// as written, e.g. `::a::b`), and the segments joined by `::` are never
/// lone (`crate::x`, `super::x::y`) even when the very first one is a
/// keyword.
fn macro_path_arg(first: Node, src: &[u8]) -> Result<Option<String>, ParseError> {
    let leading_colon = first.kind() == "::";
    let cursor = if leading_colon {
        let Some(seg) = next_token_sibling(first) else {
            return Ok(None);
        };
        if !is_path_segment_kind(seg.kind()) {
            return Ok(None);
        }
        seg
    } else if is_path_segment_kind(first.kind()) {
        first
    } else {
        return Ok(None);
    };

    let mut parts = vec![text(cursor, src)?];
    let mut cursor = cursor;
    while let Some(sep) = next_token_sibling(cursor) {
        if sep.kind() != "::" {
            break;
        }
        let Some(seg) = next_token_sibling(sep) else {
            break;
        };
        if !is_path_segment_kind(seg.kind()) {
            break;
        }
        parts.push(text(seg, src)?);
        cursor = seg;
    }

    if !leading_colon && parts.len() == 1 {
        let is_keyword = matches!(first.kind(), "self" | "crate" | "super")
            || RUST_KEYWORDS.contains(&parts[0].as_str());
        if is_keyword {
            return Ok(None);
        }
    }

    let joined = parts.join("::");
    Ok(Some(if leading_colon {
        format!("::{joined}")
    } else {
        joined
    }))
}

/// A string literal argument (`string_literal` — plain/`b"..."`/`c"..."`
/// — or `raw_string_literal` — `r"..."`/`r#"..."#`/`br"..."`, all of
/// which the grammar folds prefix/hashes and quotes into the same node
/// shape). Returns `None` for an empty-content literal (`foo!("")`) or
/// one whose raw text contains an actual newline byte — whether the
/// string's content directly embeds one, or a trailing `\` continues it
/// onto the next physical line — so neither `key_part` nor `name_part`
/// can ever put a newline into a `Decl`'s own `key`/`name`. `key_part` is
/// the literal's `string_content`/`escape_sequence` children's raw text
/// concatenated (i.e. prefix, hashes, and quotes stripped, but not
/// otherwise unescaped — an escape sequence like `\n` written as two
/// literal source characters is kept as those two characters, not
/// decoded to an actual newline, since it never spans a physical line and
/// so never trips the newline check above); `name_part` is the literal's
/// own full text, exactly as written.
fn string_literal_arg(node: Node, src: &[u8]) -> Result<Option<(String, String)>, ParseError> {
    let raw = text(node, src)?;
    if raw.contains('\n') || raw.contains('\r') {
        return Ok(None);
    }
    let mut cursor = node.walk();
    let mut content = String::new();
    for child in node.named_children(&mut cursor) {
        if matches!(child.kind(), "string_content" | "escape_sequence") {
            content.push_str(&text(child, src)?);
        }
    }
    if content.is_empty() {
        return Ok(None);
    }
    Ok(Some((content, raw)))
}

fn classify_foreign_mod(node: Node, prefix: &str, src: &[u8]) -> Result<RawUnit, ParseError> {
    let modifier = find_child_kind(node, "extern_modifier").ok_or(ParseError)?;
    let name = format!("{prefix}{}", collapse_ws(&text(modifier, src)?));
    let key = format!("mod:{name}");
    Ok(RawUnit::simple(DeclKind::Mod, name, key, None, node))
}

fn make_use_unit(node: Node, prefix: &str, src: &[u8]) -> Result<RawUnit, ParseError> {
    let arg = field(node, "argument").ok_or(ParseError)?;
    let name = format!("{prefix}{}", collapse_ws(&text(arg, src)?));
    let key = format!("use:{name}");
    Ok(RawUnit::simple(DeclKind::Use, name, key, None, node))
}

fn make_bodyless_mod_unit(node: Node, base_name: &str, prefix: &str, src: &[u8]) -> RawUnit {
    let name = format!("{prefix}{base_name}");
    let key = format!("mod:{name}");
    let span = field(node, "name").and_then(|n| maybe_span(n, src));
    RawUnit::simple(DeclKind::Mod, name, key, span, node)
}

/// Splits an inline `mod foo { ... }` into its head unit plus one unit per
/// direct child recursively partitioned by [`classify_scope`] — see this
/// module's doc ("Mods"). `prefix` is the *outer* accumulated prefix (empty
/// at the crate root); this mod's own name/key use it directly, and
/// everything found inside uses `prefix` plus this mod's own name plus
/// `::`.
fn build_mod_units(
    mod_node: Node,
    prefix: &str,
    src: &[u8],
    depth: usize,
) -> Result<Vec<RawUnit>, ParseError> {
    let name_node = field(mod_node, "name").ok_or(ParseError)?;
    let base_name = text(name_node, src)?;
    let name = format!("{prefix}{base_name}");
    let key = format!("mod:{name}");
    let name_span = maybe_span(name_node, src);

    let body = field(mod_node, "body").ok_or(ParseError)?;
    let opening_brace_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;

    let mut cursor = body.walk();
    let children: Vec<Node> = body.named_children(&mut cursor).collect();

    let inner_prefix = format!("{name}::");
    let (head_end_candidate, mut inner_units) =
        classify_scope(&children, src, &inner_prefix, depth + 1)?;
    let head_end = head_end_candidate.unwrap_or(opening_brace_line);

    if inner_units.is_empty() {
        return Ok(vec![RawUnit {
            kind: DeclKind::Mod,
            name,
            key,
            name_span,
            start_line: start_line(mod_node),
            syntactic_end: end_line(mod_node),
            overload_suffix: None,
        }]);
    }

    let mut units = vec![RawUnit {
        kind: DeclKind::Mod,
        name,
        key,
        name_span,
        start_line: start_line(mod_node),
        syntactic_end: head_end,
        overload_suffix: None,
    }];
    // The last inner unit must own the mod's own closing `}`, same as the
    // last method of an impl/class.
    let last = inner_units.last_mut().expect("checked non-empty above");
    last.syntactic_end = end_line(mod_node);
    units.append(&mut inner_units);
    Ok(units)
}

/// Splits an `impl` into its head unit plus one [`DeclKind::Method`] unit
/// per `function_item` in its body — see this module's doc ("Impls and
/// traits").
fn build_impl_units(impl_node: Node, prefix: &str, src: &[u8]) -> Result<Vec<RawUnit>, ParseError> {
    let type_field = field(impl_node, "type").ok_or(ParseError)?;
    let type_text = collapse_ws(&text(type_field, src)?);
    let trait_field = field(impl_node, "trait");
    let trait_text = match trait_field {
        Some(t) => Some(collapse_ws(&text(t, src)?)),
        None => None,
    };

    // Built from the `trait`/`type` fields' own (whitespace-collapsed)
    // text, not a raw byte span from `impl` through `type` — a byte span
    // would swallow any comment sitting between them (`impl /* c */ Foo`).
    // `is_negative` (a bare `!` token, a direct child of `impl_node`
    // between `impl`/`impl<...>` and the trait field) is checked
    // separately, since the grammar keeps it as an anonymous token rather
    // than folding it into the `trait` field's own text.
    let is_negative = find_child_kind(impl_node, "!").is_some();
    let base_name = match &trait_text {
        Some(tt) => format!("{}{tt} for {type_text}", if is_negative { "!" } else { "" }),
        None => type_text.clone(),
    };
    let name = format!("{prefix}{base_name}");
    let key = format!("impl:{name}");
    // The impl's own name doesn't point at a single node (it's built from
    // up to two fields plus a `!`), but the `type` field alone — the Self
    // type, present for both an inherent and a trait impl — is a
    // reasonable single thing to highlight, when it's single-line.
    let impl_name_span = maybe_span(type_field, src);

    let body = field(impl_node, "body").ok_or(ParseError)?;
    let opening_brace_line = find_child_kind(body, "{").map(end_line).ok_or(ParseError)?;

    let mut cursor = body.walk();
    let members: Vec<Node> = body.named_children(&mut cursor).collect();

    let method_positions: Vec<usize> = members
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind() == "function_item")
        .map(|(i, _)| i)
        .collect();

    if method_positions.is_empty() {
        return Ok(vec![RawUnit {
            kind: DeclKind::Impl,
            name,
            key,
            name_span: impl_name_span,
            start_line: start_line(impl_node),
            syntactic_end: end_line(impl_node),
            overload_suffix: None,
        }]);
    }

    let first_method_idx = method_positions[0];
    let head_end = members[..first_method_idx]
        .iter()
        .rev()
        .find(|n| matches!(n.kind(), "const_item" | "type_item"))
        .map(|n| end_line(*n))
        .unwrap_or(opening_brace_line);

    let mut units = vec![RawUnit {
        kind: DeclKind::Impl,
        name: name.clone(),
        key,
        name_span: impl_name_span,
        start_line: start_line(impl_node),
        syntactic_end: head_end,
        overload_suffix: None,
    }];

    // `<Type as Trait>::method` for a trait impl, `Type::method` for an
    // inherent one — computed once from the same (independently
    // collapsed) `type`/`trait` text, per this module's doc.
    let method_owner = match &trait_text {
        Some(tt) => format!("<{type_text} as {tt}>"),
        None => type_text,
    };

    let last_method_idx = *method_positions.last().expect("checked non-empty above");
    for mi in method_positions {
        let method_node = members[mi];
        let name_node = field(method_node, "name").ok_or(ParseError)?;
        let name = format!("{prefix}{method_owner}::{}", text(name_node, src)?);
        let key = format!("method:{name}");
        let end = if mi == last_method_idx {
            end_line(impl_node)
        } else {
            end_line(method_node)
        };
        units.push(RawUnit {
            kind: DeclKind::Method,
            name,
            key,
            name_span: maybe_span(name_node, src),
            start_line: start_line(method_node),
            syntactic_end: end,
            overload_suffix: None,
        });
    }

    Ok(units)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Language, Outline, outline};

    fn decls(src: &str) -> Vec<Decl> {
        match RustLanguage.decls(src.as_bytes()) {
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
    // these are Rust-specific behaviors. ---

    #[test]
    fn plain_function() {
        let d = decls("fn f() {}\n");
        let f = find(&d, "func:f");
        assert_eq!(f.name, "f");
        assert_eq!(f.kind, DeclKind::Func);
        assert_partitions(&d, line_count("fn f() {}\n"));
    }

    #[test]
    fn qualifiers_do_not_affect_key() {
        let a = decls("fn f() {}\n");
        let b = decls("pub fn f() {}\n");
        assert_eq!(find(&a, "func:f").key, find(&b, "func:f").key);
        let c = decls("pub(crate) async unsafe fn f() {}\n");
        assert_eq!(find(&a, "func:f").key, find(&c, "func:f").key);
        let e = decls("extern \"C\" fn f() {}\n");
        assert_eq!(find(&a, "func:f").key, find(&e, "func:f").key);
    }

    #[test]
    fn struct_union_enum_trait_type_const_static_kinds() {
        let src = "struct S {\n    a: i32,\n}\n\nunion U {\n    a: i32,\n}\n\nenum E {\n    A,\n}\n\ntrait T {\n    fn m(&self);\n}\n\ntype Y = i32;\n\nconst C: i32 = 1;\n\nstatic V: i32 = 1;\n";
        let d = decls(src);
        assert_eq!(find(&d, "struct:S").kind, DeclKind::Struct);
        assert_eq!(find(&d, "struct:U").kind, DeclKind::Struct);
        assert_eq!(find(&d, "enum:E").kind, DeclKind::Enum);
        assert_eq!(find(&d, "trait:T").kind, DeclKind::Trait);
        assert_eq!(find(&d, "type:Y").kind, DeclKind::Type);
        assert_eq!(find(&d, "const:C").kind, DeclKind::Const);
        assert_eq!(find(&d, "var:V").kind, DeclKind::Var);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn static_mut_is_var_kind() {
        let d = decls("static mut X: i32 = 1;\n");
        assert_eq!(find(&d, "var:X").kind, DeclKind::Var);
    }

    #[test]
    fn trait_is_a_single_unit_never_split() {
        let src = "trait T {\n    fn a(&self);\n\n    fn b(&self) {}\n}\n";
        let d = decls(src);
        let t = find(&d, "trait:T");
        assert_eq!(t.start_line, 1);
        assert_eq!(t.end_line, line_count(src));
        assert!(d.iter().all(|x| x.kind != DeclKind::Method));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn attribute_and_doc_comment_attach_to_the_next_unit() {
        let src = "fn a() {}\n\n/// doc for b\n#[inline]\npub fn b() {}\n";
        let d = decls(src);
        let a = find(&d, "func:a");
        assert_eq!(a.end_line, 2, "blank line after a belongs to a");
        let b = find(&d, "func:b");
        assert_eq!(
            b.start_line, 3,
            "doc comment and attribute ride along with b"
        );
        assert_eq!(b.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn blank_line_absorption_after_a_unit() {
        let src = "fn a() {}\n\n\nfn b() {}\n";
        let d = decls(src);
        let a = find(&d, "func:a");
        assert_eq!(a.end_line, 3, "both blank lines belong to a");
        let b = find(&d, "func:b");
        assert_eq!(b.start_line, 4);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn crate_doc_and_inner_attribute_form_the_header() {
        let src = "//! crate doc\n#![allow(dead_code)]\nuse std::fmt;\n\nfn f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.name, "");
        assert_eq!(h.name_span, None);
        assert_eq!(h.end_line, 4);
        assert!(d.iter().all(|x| x.key != "use:std::fmt"), "{d:#?}");
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 5);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn no_header_content_means_no_header_decl() {
        let src = "fn f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "header"));
        assert_eq!(find(&d, "func:f").start_line, 1);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn use_only_file_is_header_only() {
        let src = "use std::fmt;\nuse std::io;\n";
        let d = decls(src);
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn leading_bodyless_mod_and_extern_crate_are_header_ish() {
        let src = "mod a;\nextern crate serde;\nuse std::fmt;\n\nfn f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 4);
        assert!(d.iter().all(|x| x.key != "mod:a"), "{d:#?}");
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 5);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn mid_file_uses_merge_into_one_unit() {
        let src = "fn f() {}\n\nuse std::fmt;\nuse std::io;\n\nfn g() {}\n";
        let d = decls(src);
        let u = find(&d, "use:std::fmt");
        assert_eq!(u.name, "std::fmt", "named after the first use");
        assert_eq!(u.start_line, 3);
        assert_eq!(
            u.end_line, 5,
            "trailing blank belongs to the merged use unit"
        );
        let g = find(&d, "func:g");
        assert_eq!(g.start_line, 6);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn mid_file_use_list_and_braced_import_name() {
        let src = "fn f() {}\n\nuse std::io::{Read, Write};\n";
        let d = decls(src);
        assert_eq!(find(&d, "use:std::io::{Read, Write}").kind, DeclKind::Use);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn late_extern_crate_rides_along_not_its_own_unit() {
        let src = "fn f() {}\n\nextern crate serde;\nfn g() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.kind != DeclKind::Mod));
        let f = find(&d, "func:f");
        assert_eq!(f.end_line, 2);
        let g = find(&d, "func:g");
        assert_eq!(g.start_line, 3, "extern crate rode along into g");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn late_bodyless_mod_is_its_own_unit() {
        let src = "fn f() {}\n\nmod a;\n";
        let d = decls(src);
        let m = find(&d, "mod:a");
        assert_eq!(m.kind, DeclKind::Mod);
        assert_eq!(m.name, "a");
        assert_eq!(m.start_line, 3);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn macro_definition_kind() {
        let src = "macro_rules! m {\n    () => {};\n}\n";
        let d = decls(src);
        let m = find(&d, "macro:m");
        assert_eq!(m.kind, DeclKind::Macro);
        assert_eq!(m.name, "m");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn block_form_macro_invocation_statement() {
        let src = "thread_local! {\n    static X: i32 = 1;\n}\n";
        let d = decls(src);
        let s = find(&d, "stmt:thread_local!");
        assert_eq!(s.kind, DeclKind::Stmt);
        assert_eq!(s.name, "thread_local!");
        assert_eq!(s.name_span, None);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn paren_form_macro_invocation_statement_with_semicolon() {
        let src = "include!(\"foo.rs\");\n";
        let d = decls(src);
        let s = find(&d, "stmt:include!:foo.rs");
        assert_eq!(s.name, "include! \"foo.rs\"");
        assert_eq!(
            s.end_line,
            line_count(src),
            "trailing ; belongs to the unit"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn scoped_macro_invocation_keeps_the_path() {
        let src = "a::b::c!(1, 2);\n";
        let d = decls(src);
        assert_eq!(find(&d, "stmt:a::b::c!").name, "a::b::c!");
    }

    // --- macro-invocation `Stmt` leading argument ---

    #[test]
    fn macro_stmt_arg_plain_identifier() {
        let d = decls("define_id!(UserId);\n");
        let s = find(&d, "stmt:define_id!:UserId");
        assert_eq!(s.name, "define_id! UserId");
    }

    #[test]
    fn macro_stmt_arg_only_the_first_argument_counts() {
        let d = decls("impl_from!(IoError, io::Error);\n");
        let s = find(&d, "stmt:impl_from!:IoError");
        assert_eq!(s.name, "impl_from! IoError");
    }

    #[test]
    fn macro_stmt_arg_scoped_macro_path_with_string_literal_arg() {
        let d = decls("tonic::include_proto!(\"helloworld\");\n");
        let s = find(&d, "stmt:tonic::include_proto!:helloworld");
        assert_eq!(s.name, "tonic::include_proto! \"helloworld\"");
    }

    #[test]
    fn macro_stmt_arg_stops_before_a_colon() {
        let d = decls("assert_impl_all!(Foo: Send, Sync);\n");
        let s = find(&d, "stmt:assert_impl_all!:Foo");
        assert_eq!(s.name, "assert_impl_all! Foo");
    }

    #[test]
    fn macro_stmt_arg_whole_path_is_kept() {
        let d = decls("m!(io::Error);\n");
        let s = find(&d, "stmt:m!:io::Error");
        assert_eq!(s.name, "m! io::Error");
    }

    #[test]
    fn macro_stmt_arg_keyword_first_token_is_name_only() {
        let a = decls("thread_local! {\n    static FOO: i32 = 1;\n}\n");
        assert_eq!(find(&a, "stmt:thread_local!").name, "thread_local!");

        let b = decls("bitflags! {\n    pub struct F: u8 {\n        const A = 1;\n    }\n}\n");
        assert_eq!(find(&b, "stmt:bitflags!").name, "bitflags!");
    }

    #[test]
    fn macro_stmt_arg_self_capital_self_crate_super_never_count() {
        for src in ["m!(self);\n", "m!(Self);\n", "m!(crate);\n", "m!(super);\n"] {
            let d = decls(src);
            assert_eq!(find(&d, "stmt:m!").name, "m!", "src: {src}");
        }
    }

    #[test]
    fn macro_stmt_arg_raw_identifier_counts_as_written() {
        let d = decls("m!(r#type);\n");
        let s = find(&d, "stmt:m!:r#type");
        assert_eq!(s.name, "m! r#type");
    }

    #[test]
    fn macro_stmt_arg_non_identifier_non_string_first_token_is_name_only() {
        let d = decls("m!(42);\n");
        assert_eq!(find(&d, "stmt:m!").name, "m!");
    }

    #[test]
    fn macro_stmt_arg_empty_invocation_is_name_only() {
        let d = decls("m!();\n");
        assert_eq!(find(&d, "stmt:m!").name, "m!");
    }

    #[test]
    fn macro_stmt_arg_inserting_a_new_one_leaves_the_others_keys_unchanged() {
        let before = "impl_from!(IoError, io::Error);\ntonic::include_proto!(\"helloworld\");\nassert_impl_all!(Foo: Send, Sync);\n";
        let after = "define_id!(OrgId);\nimpl_from!(IoError, io::Error);\ntonic::include_proto!(\"helloworld\");\nassert_impl_all!(Foo: Send, Sync);\n";
        let a = decls(before);
        let b = decls(after);
        for key in [
            "stmt:impl_from!:IoError",
            "stmt:tonic::include_proto!:helloworld",
            "stmt:assert_impl_all!:Foo",
        ] {
            assert_eq!(
                find(&a, key).key,
                find(&b, key).key,
                "inserting a new macro stmt before the others must not renumber their keys"
            );
        }
        assert!(b.iter().any(|x| x.key == "stmt:define_id!:OrgId"));
    }

    // --- d1: crate/self/super/leading-:: as a path start ---

    #[test]
    fn macro_stmt_arg_crate_super_as_path_starts() {
        let a = decls("foo!(crate::x);\n");
        assert_eq!(find(&a, "stmt:foo!:crate::x").name, "foo! crate::x");
        let b = decls("foo!(super::x::y);\n");
        assert_eq!(find(&b, "stmt:foo!:super::x::y").name, "foo! super::x::y");
    }

    #[test]
    fn macro_stmt_arg_leading_double_colon_kept_as_written() {
        let a = decls("foo!(::a::b);\n");
        assert_eq!(find(&a, "stmt:foo!:::a::b").name, "foo! ::a::b");
        let b = decls("foo!(::a);\n");
        assert_eq!(find(&b, "stmt:foo!:::a").name, "foo! ::a");
    }

    #[test]
    fn macro_stmt_arg_lone_leading_double_colon_with_nothing_after_is_name_only() {
        let d = decls("foo!(::);\n");
        assert_eq!(find(&d, "stmt:foo!").name, "foo!");
    }

    #[test]
    fn macro_stmt_arg_keyword_mid_path_does_not_truncate() {
        let a = decls("foo!(a::self);\n");
        assert_eq!(find(&a, "stmt:foo!:a::self").name, "foo! a::self");
        let b = decls("foo!(a::Self);\n");
        assert_eq!(find(&b, "stmt:foo!:a::Self").name, "foo! a::Self");
    }

    #[test]
    fn macro_stmt_arg_bare_self_capital_self_crate_super_alone_never_count() {
        for src in ["m!(self);\n", "m!(Self);\n", "m!(crate);\n", "m!(super);\n"] {
            let d = decls(src);
            assert_eq!(find(&d, "stmt:m!").name, "m!", "src: {src}");
        }
    }

    // --- d2: byte/C/raw string literal kinds ---

    #[test]
    fn macro_stmt_arg_byte_and_c_string_prefixes_count() {
        let b = decls("m!(b\"x\");\n");
        let s = find(&b, "stmt:m!:x");
        assert_eq!(s.name, "m! b\"x\"");
        let c = decls("m!(c\"x\");\n");
        let s = find(&c, "stmt:m!:x");
        assert_eq!(s.name, "m! c\"x\"");
    }

    #[test]
    fn macro_stmt_arg_raw_string_variants_count() {
        let a = decls("m!(r\"x\");\n");
        assert_eq!(find(&a, "stmt:m!:x").name, "m! r\"x\"");
        let b = decls("m!(r#\"x\"#);\n");
        assert_eq!(find(&b, "stmt:m!:x").name, "m! r#\"x\"#");
        let c = decls("m!(br\"x\");\n");
        assert_eq!(find(&c, "stmt:m!:x").name, "m! br\"x\"");
    }

    #[test]
    fn macro_stmt_arg_empty_string_content_is_name_only() {
        let d = decls("foo!(\"\");\n");
        assert_eq!(find(&d, "stmt:foo!").name, "foo!");
    }

    // --- d3: a newline anywhere in the string disqualifies it ---

    #[test]
    fn macro_stmt_arg_string_with_an_embedded_newline_is_name_only() {
        let src = "foo!(\"a\nb\");\n";
        let d = decls(src);
        assert_eq!(find(&d, "stmt:foo!").name, "foo!");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn macro_stmt_arg_string_continued_across_lines_with_backslash_is_name_only() {
        let src = "foo!(\"a\\\n   b\");\n";
        let d = decls(src);
        assert_eq!(find(&d, "stmt:foo!").name, "foo!");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn macro_stmt_arg_names_never_contain_a_newline() {
        for src in [
            "foo!(\"a\nb\");\n",
            "foo!(\"a\\\n   b\");\n",
            "foo!(a);\nbar!(\"x\");\n",
        ] {
            let d = decls(src);
            for decl in &d {
                assert!(
                    !decl.name.contains('\n'),
                    "name {:?} must never contain a newline (src: {src})",
                    decl.name
                );
            }
        }
    }

    #[test]
    fn macro_stmt_arg_escape_sequence_n_is_not_a_real_newline() {
        // Two literal source characters, `\` then `n` — not an actual
        // newline byte, so this single-line literal still counts.
        let src = "foo!(\"a\\nb\");\n";
        let d = decls(src);
        let s = find(&d, "stmt:foo!:a\\nb");
        assert_eq!(s.name, "foo! \"a\\nb\"");
        assert_partitions(&d, line_count(src));
    }

    // --- d4: whitespace-normalized macro path ---

    #[test]
    fn macro_stmt_arg_normalizes_whitespace_around_the_macro_path_and_bang() {
        let src = "a :: b ! (x);\n";
        let d = decls(src);
        let s = find(&d, "stmt:a::b!:x");
        assert_eq!(s.name, "a::b! x");
    }

    // --- d5: a comment before the first token is skipped ---

    #[test]
    fn macro_stmt_arg_leading_comment_inside_the_token_tree_is_skipped() {
        let d = decls("foo!(/* c */ a);\n");
        assert_eq!(find(&d, "stmt:foo!:a").name, "foo! a");
    }

    #[test]
    fn foreign_mod_is_a_single_unit_with_abi_name() {
        let src = "extern \"C\" {\n    fn c_func();\n}\n";
        let d = decls(src);
        let m = find(&d, "mod:extern \"C\"");
        assert_eq!(m.kind, DeclKind::Mod);
        assert_eq!(m.name, "extern \"C\"");
        assert_eq!(m.start_line, 1);
        assert_eq!(m.end_line, line_count(src));
        assert!(d.iter().all(|x| x.kind != DeclKind::Func));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn bare_extern_mod_with_no_abi_string() {
        let d = decls("extern {\n    fn c_func();\n}\n");
        assert_eq!(find(&d, "mod:extern").name, "extern");
    }

    #[test]
    fn impl_with_no_methods_is_a_single_unit() {
        let src = "struct Foo;\n\nimpl Foo {\n    const X: i32 = 1;\n}\n";
        let d = decls(src);
        let i = find(&d, "impl:Foo");
        assert_eq!(i.kind, DeclKind::Impl);
        assert_eq!(i.end_line, line_count(src));
        assert!(d.iter().all(|x| x.kind != DeclKind::Method));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn impl_head_includes_assoc_consts_and_types_before_first_method() {
        let src = "struct Foo;\n\nimpl Foo {\n    const X: i32 = 1;\n    type Y = i32;\n\n    fn new() -> Self {\n        Foo\n    }\n\n    fn get(&self) -> i32 {\n        0\n    }\n}\n";
        let d = decls(src);
        let head = find(&d, "impl:Foo");
        assert_eq!(head.start_line, 3);
        // Head ends at the last assoc member (`type Y`, line 5) plus its
        // own trailing blank (line 6).
        assert_eq!(head.end_line, 6);
        let new = find(&d, "method:Foo::new");
        assert_eq!(new.start_line, 7);
        let get = find(&d, "method:Foo::get");
        assert_eq!(get.start_line, 11);
        assert_eq!(
            get.end_line,
            line_count(src),
            "last method owns the closing brace"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn impl_head_with_no_assoc_members_ends_at_opening_brace() {
        let src = "struct Foo;\n\nimpl Foo {\n    fn new() -> Self {\n        Foo\n    }\n}\n";
        let d = decls(src);
        let head = find(&d, "impl:Foo");
        assert_eq!(head.start_line, 3);
        assert_eq!(head.end_line, 3, "head ends at the opening brace line");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn attribute_before_a_method_does_not_extend_the_head() {
        let src = "struct Foo;\n\nimpl Foo {\n    #[inline]\n    fn new() -> Self {\n        Foo\n    }\n}\n";
        let d = decls(src);
        let head = find(&d, "impl:Foo");
        assert_eq!(head.end_line, 3, "attribute rides along with the method");
        let m = find(&d, "method:Foo::new");
        assert_eq!(m.start_line, 4);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn inherent_generic_impl_keeps_type_args_in_name() {
        let src = "struct Foo<T> {\n    x: T,\n}\n\nimpl<T> Foo<T> {\n    fn new(x: T) -> Self {\n        Foo { x }\n    }\n}\n";
        let d = decls(src);
        let head = find(&d, "impl:Foo<T>");
        assert_eq!(head.kind, DeclKind::Impl);
        assert_eq!(find(&d, "method:Foo<T>::new").kind, DeclKind::Method);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn trait_impl_method_name_uses_angle_bracket_form() {
        let src = "struct Foo;\n\ntrait Bar {\n    fn bar(&self);\n}\n\nimpl Bar for Foo {\n    fn bar(&self) {}\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "impl:Bar for Foo").kind, DeclKind::Impl);
        let m = find(&d, "method:<Foo as Bar>::bar");
        assert_eq!(m.name, "<Foo as Bar>::bar");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn two_generic_trait_impls_for_the_same_type_have_distinct_keys() {
        let src = "struct Error;\n\nimpl From<A> for Error {\n    fn from(_e: A) -> Self {\n        Error\n    }\n}\n\nimpl From<B> for Error {\n    fn from(_e: B) -> Self {\n        Error\n    }\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "impl:From<A> for Error").kind, DeclKind::Impl);
        assert_eq!(find(&d, "impl:From<B> for Error").kind, DeclKind::Impl);
        assert!(
            d.iter().all(|x| x.key != "impl:From<A> for Error#2"),
            "distinct generic args must not collide: {d:#?}"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn negative_impl_keeps_bang_but_drops_unsafe() {
        let src = "struct Foo;\n\nunsafe impl Send for Foo {}\n\nimpl !Sync for Foo {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "impl:Send for Foo").name, "Send for Foo");
        assert_eq!(find(&d, "impl:!Sync for Foo").name, "!Sync for Foo");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn where_clause_and_generic_param_list_excluded_from_impl_name() {
        let src = "trait Debug2 {}\n\nstruct Foo<T> {\n    x: T,\n}\n\nimpl<T> Foo<T>\nwhere\n    T: Clone,\n{\n    fn new(x: T) -> Self {\n        Foo { x }\n    }\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "impl:Foo<T>").name, "Foo<T>");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn nested_cfg_test_mod_prefixes_every_inner_name_and_key() {
        let src = "fn prod() {}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn a() {}\n}\n";
        let d = decls(src);
        assert_eq!(find(&d, "func:prod").kind, DeclKind::Func);
        let head = find(&d, "mod:tests");
        assert_eq!(head.name, "tests");
        let a = find(&d, "func:tests::a");
        assert_eq!(a.name, "tests::a");
        assert_eq!(
            a.end_line,
            line_count(src),
            "last inner unit owns the mod's closing brace"
        );
        assert!(
            d.iter().all(|x| x.key != "use:tests::super::*"),
            "leading use inside the mod folds into the head: {d:#?}"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn mod_in_mod_double_prefixes() {
        let src = "mod outer {\n    mod inner {\n        fn f() {}\n    }\n}\n";
        let d = decls(src);
        let outer = find(&d, "mod:outer");
        assert_eq!(outer.name, "outer");
        let inner = find(&d, "mod:outer::inner");
        assert_eq!(inner.name, "outer::inner");
        let f = find(&d, "func:outer::inner::f");
        assert_eq!(f.name, "outer::inner::f");
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn nested_impl_inside_mod_gets_prefixed_including_trait_impl_form() {
        let src = "mod tests {\n    struct Foo;\n\n    trait Display2 {\n        fn fmt2(&self);\n    }\n\n    impl Display2 for Foo {\n        fn fmt2(&self) {}\n    }\n}\n";
        let d = decls(src);
        assert_eq!(
            find(&d, "impl:tests::Display2 for Foo").kind,
            DeclKind::Impl
        );
        let m = find(&d, "method:tests::<Foo as Display2>::fmt2");
        assert_eq!(m.name, "tests::<Foo as Display2>::fmt2");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn inline_mod_with_no_inner_units_is_a_single_unit() {
        let d = decls("mod empty {\n}\n");
        assert_eq!(d.len(), 1);
        assert_eq!(find(&d, "mod:empty").kind, DeclKind::Mod);

        let d2 = decls("mod only_use {\n    use super::*;\n}\n");
        assert_eq!(d2.len(), 1);
        assert_eq!(find(&d2, "mod:only_use").kind, DeclKind::Mod);
    }

    #[test]
    fn inline_mod_with_no_header_ish_content_head_ends_at_opening_brace() {
        let src = "mod m {\n    fn f() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "mod:m");
        assert_eq!(head.start_line, 1);
        assert_eq!(head.end_line, 1, "head ends at the opening brace line");
        let f = find(&d, "func:m::f");
        assert_eq!(f.start_line, 2);
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn same_line_join_top_level_items() {
        let src = "struct A; struct B;\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "struct:B"), "{d:#?}");
        let a = find(&d, "struct:A");
        assert_eq!(a.start_line, 1);
        assert_eq!(a.end_line, 1);
    }

    #[test]
    fn same_line_join_across_a_mod_boundary() {
        let src = "mod a {\n    fn f() {}\n}fn g() {}\n";
        let d = decls(src);
        assert!(
            d.iter().all(|x| x.key != "func:g"),
            "g on the same line as the mod's closing brace merges into it: {d:#?}"
        );
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn syntax_error_yields_parse_error() {
        let src = "fn f( {\n";
        let err = RustLanguage.decls(src.as_bytes()).unwrap_err();
        assert_eq!(err, ParseError);
        assert_eq!(outline("bad.rs", src.as_bytes()), Outline::ParseError);
    }

    #[test]
    fn empty_file_is_a_single_header_unit() {
        let d = decls("");
        assert_eq!(d.len(), 1);
        assert_eq!(d[0].kind, DeclKind::Header);
        assert_eq!(d[0].start_line, 1);
        assert_eq!(d[0].end_line, 1);
    }

    #[test]
    fn crlf_input_still_partitions_correctly() {
        let src = "fn a() {\r\n}\r\n\r\nfn b() {\r\n}\r\n";
        let d = decls(src);
        assert_partitions(&d, line_count(src));
        assert_eq!(find(&d, "func:a").start_line, 1);
        assert_eq!(find(&d, "func:b").start_line, 4);
    }

    #[test]
    fn non_utf8_input_yields_parse_error() {
        let mut src = b"fn f() { ".to_vec();
        src.push(0xff);
        src.push(0xfe);
        src.extend_from_slice(b" }\n");
        let err = RustLanguage.decls(&src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn nul_byte_input_yields_parse_error() {
        let src = b"fn f() {}\n\0\n";
        let err = RustLanguage.decls(src).unwrap_err();
        assert_eq!(err, ParseError);
    }

    #[test]
    fn editing_one_function_does_not_change_a_neighbors_hash() {
        let src = "fn a() {\n    1\n}\n\nfn b() {\n    2\n}\n";
        let d = decls(src);
        let b_hash = find(&d, "func:b").hash.clone();

        let edited = "fn a() {\n    100\n}\n\nfn b() {\n    2\n}\n";
        let d2 = decls(edited);
        assert_eq!(
            find(&d2, "func:b").hash,
            b_hash,
            "b is untouched by a's edit"
        );
        assert_ne!(find(&d, "func:a").hash, find(&d2, "func:a").hash);
    }

    #[test]
    fn partition_property_holds_for_all_fixtures() {
        for src in [
            "",
            "fn f() {}\n",
            "fn f() {}",
            "//! doc\n\nfn f() {}\n",
            "struct S {\n    a: i32,\n}\n",
            "impl S {\n    fn new() -> Self {\n        S { a: 0 }\n    }\n}\n",
            "trait T {\n    fn m(&self);\n}\n",
            "mod a {\n    fn f() {}\n}\n",
            "mod a;\n",
            "use std::fmt;\n",
            "macro_rules! m {\n    () => {};\n}\n",
            "thread_local! {\n    static X: i32 = 1;\n}\n",
            "include!(\"x.rs\");\n",
            "extern \"C\" {\n    fn c();\n}\n",
            "fn f() {}\r\n\r\n",
            "fn f() {}\n\n\n",
            "  \t\nfn f() {}\n\t\n",
            "struct A; struct B;\n",
            "unsafe impl Send for Foo {}\n\nstruct Foo;\n",
            "impl !Send for Foo {}\n\nstruct Foo;\n",
            "mod outer {\n    mod inner {\n        fn f() {}\n    }\n}\n",
            "#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn a() {}\n}\n",
            // --- Opus review follow-ups (a1/a2, b1, b2, c2) ---
            "//! doc\nfn f() {}\n",
            "//! a\n//! b\nfn f() {}\nfn g() {}\n",
            "//!\nfn f() {}\n",
            "//! d\n#[derive(Debug)]\nstruct S;\n",
            "mod m {\n    //! inner doc\n    fn f() {}\n}\n",
            "use std::fmt; fn f() {}\n",
            "#![allow(x)] fn main() {}\n",
            "extern crate a; fn f() {}\n",
            "mod m {\n    use a; fn f() {}\n}\n",
            "mod m { fn f() {}\n    fn g() {}\n}\n",
            "fn a() {}\nmod m {\n    fn f() {}\n    use x;\n}\nuse y;\nfn b() {}\n",
            "impl /* c */ Foo {\n    fn f() {}\n}\n",
        ] {
            let d = decls(src);
            assert_partitions(&d, line_count(src));
        }
    }

    // --- Opus review follow-ups (regression tests for reported bugs) ---

    #[test]
    fn crate_doc_comment_end_line_does_not_swallow_the_next_line() {
        // tree-sitter-rust's `//!`/`///` line-comment span includes its
        // own trailing newline (its `doc_comment` child's span extends
        // through it); naively computing the end line as
        // `end_position().row + 1` made the header swallow the next line
        // entirely, turning this into a `ParseError` (the "header" would
        // reach past `fn f() {}`'s own start line, an inverted range).
        let src = "//! doc\nfn f() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 1);
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 2);
        assert_eq!(f.end_line, 2);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn two_crate_doc_lines_then_two_functions() {
        let src = "//! a\n//! b\nfn f() {}\nfn g() {}\n";
        let d = decls(src);
        let h = find(&d, "header");
        assert_eq!(h.end_line, 2);
        assert_eq!(find(&d, "func:f").start_line, 3);
        assert_eq!(find(&d, "func:g").start_line, 4);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn crate_doc_crlf_does_not_swallow_the_next_line() {
        let src = "//! doc\r\nfn f() {}\r\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 1);
        assert_eq!(find(&d, "func:f").start_line, 2);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn bare_crate_doc_marker_does_not_swallow_the_next_line() {
        let src = "//!\nfn f() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 1);
        assert_eq!(find(&d, "func:f").start_line, 2);
    }

    #[test]
    fn derive_attribute_after_crate_doc_does_not_ride_into_the_header() {
        let src = "//! d\n#[derive(Debug)]\nstruct S;\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 1);
        let s = find(&d, "struct:S");
        assert_eq!(
            s.start_line, 2,
            "the attribute rides along with S, not the header"
        );
        assert_eq!(s.end_line, 3);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn outer_doc_after_crate_doc_does_not_ride_into_the_header() {
        let src = "//! d\n/// doc\nfn f() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 1);
        assert_eq!(find(&d, "func:f").start_line, 2);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn mod_inner_doc_comment_does_not_swallow_the_first_inner_unit() {
        let src = "mod m {\n    //! inner doc\n    fn f() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "mod:m");
        assert_eq!(head.end_line, 2);
        let f = find(&d, "func:m::f");
        assert_eq!(f.start_line, 3);
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn mod_inner_doc_then_attribute_then_test_fn() {
        let src = "mod m {\n    //! d\n    #[test]\n    fn f() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "mod:m");
        assert_eq!(head.end_line, 2);
        let f = find(&d, "func:m::f");
        assert_eq!(
            f.start_line, 3,
            "the attribute rides along with f, not the head"
        );
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn block_inner_doc_comment_is_single_line_and_unaffected() {
        let src = "/*! crate */\nfn f() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "header").end_line, 1);
        assert_eq!(find(&d, "func:f").start_line, 2);
    }

    #[test]
    fn late_use_on_the_same_line_as_the_first_unit_is_not_a_parse_error() {
        let src = "use std::fmt; fn f() {}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "header"), "{d:#?}");
        let f = find(&d, "func:f");
        assert_eq!(f.start_line, 1);
        assert_eq!(f.end_line, 1);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn inner_attribute_on_the_same_line_as_the_first_unit_is_not_a_parse_error() {
        let src = "#![allow(x)] fn main() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "func:main").start_line, 1);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn extern_crate_on_the_same_line_as_the_first_unit_is_not_a_parse_error() {
        let src = "extern crate a; fn f() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "func:f").start_line, 1);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn block_inner_doc_on_the_same_line_as_the_first_unit_is_not_a_parse_error() {
        let src = "/*! a */ fn f() {}\n";
        let d = decls(src);
        assert_eq!(find(&d, "func:f").start_line, 1);
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn mod_head_clamps_when_a_use_shares_the_first_inner_units_line() {
        let src = "mod m {\n    use a; fn f() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "mod:m");
        assert_eq!(head.start_line, 1);
        assert_eq!(head.end_line, 1, "head must not swallow line 2");
        let f = find(&d, "func:m::f");
        assert_eq!(f.start_line, 2);
        assert_eq!(f.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn mod_head_absorbs_a_same_line_first_unit_via_the_same_line_merge() {
        // Here the first inner unit starts on the very same line as
        // `mod m {` itself (not a header-ish node sharing that line): the
        // clamp still fires, but the global same-line merge then folds it
        // straight back into the head, which is the desired outcome.
        let src = "mod m { fn f() {}\n    fn g() {}\n}\n";
        let d = decls(src);
        assert!(d.iter().all(|x| x.key != "func:m::f"), "{d:#?}");
        let head = find(&d, "mod:m");
        assert_eq!(head.start_line, 1);
        let g = find(&d, "func:m::g");
        assert_eq!(g.start_line, 2);
        assert_eq!(g.end_line, line_count(src));
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn late_use_does_not_merge_with_a_nested_mods_trailing_use() {
        let src = "fn a() {}\nmod m {\n    fn f() {}\n    use x;\n}\nuse y;\nfn b() {}\n";
        let d = decls(src);
        let mx = find(&d, "use:m::x");
        assert_eq!(mx.name, "m::x");
        let y = find(&d, "use:y");
        assert_eq!(y.name, "y");
        assert_ne!(mx.key, y.key, "{d:#?}");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn late_use_does_not_merge_with_a_nested_mods_trailing_use_across_a_blank_line() {
        let src = "mod m {\n    fn f() {}\n    use x;\n}\n\nuse y;\nfn g() {}\n";
        let d = decls(src);
        assert!(d.iter().any(|x| x.key == "use:m::x"), "{d:#?}");
        assert!(d.iter().any(|x| x.key == "use:y"), "{d:#?}");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn comment_inside_an_impl_head_is_not_part_of_the_name() {
        let src = "impl /* c */ Foo {\n    fn f() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "impl:Foo");
        assert_eq!(head.name, "Foo");
        assert_partitions(&d, line_count(src));
    }

    #[test]
    fn impl_head_name_span_points_at_the_type_field() {
        let src = "struct Foo;\n\nimpl Foo {\n    fn f() {}\n}\n";
        let d = decls(src);
        let head = find(&d, "impl:Foo");
        let span = head.name_span.expect("name_span");
        let line = "impl Foo {";
        let start = line.find("Foo").unwrap();
        assert_eq!(span.line, 3);
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, start + "Foo".chars().count());
    }

    #[test]
    fn impl_head_name_span_for_a_trait_impl_also_points_at_the_type() {
        let src = "struct Foo;\n\ntrait Bar {\n    fn bar(&self);\n}\n\nimpl Bar for Foo {\n    fn bar(&self) {}\n}\n";
        let d = decls(src);
        let head = find(&d, "impl:Bar for Foo");
        let span = head.name_span.expect("name_span");
        let line = "impl Bar for Foo {";
        let start = line.find("Foo").unwrap();
        assert_eq!(span.line, 7);
        assert_eq!(span.start_char, start);
        assert_eq!(span.end_char, start + "Foo".chars().count());
    }

    #[test]
    fn impl_with_no_methods_also_has_a_name_span() {
        let src = "struct Foo;\n\nimpl Foo {\n    const X: i32 = 1;\n}\n";
        let d = decls(src);
        assert!(find(&d, "impl:Foo").name_span.is_some());
    }

    // --- deep trees ---

    /// Runs `outline` on a thread with a 2 MB stack (tokio's blocking
    /// threads have 2 MiB): a walk that recurses once per tree level dies
    /// there on a tree tens of thousands of levels deep.
    fn outline_on_small_stack(src: String) -> Outline {
        std::thread::Builder::new()
            .stack_size(2 << 20)
            .spawn(move || outline("deep.rs", src.as_bytes()))
            .unwrap()
            .join()
            .expect("outline must not overflow the stack or panic")
    }

    #[test]
    fn deep_mod_nesting_is_a_parse_error_without_overflow() {
        let n = 50_000;
        let src = format!("{}{}", "mod a { ".repeat(n), "}".repeat(n));
        assert_eq!(outline_on_small_stack(src), Outline::ParseError);
    }

    #[test]
    fn nesting_limit_boundary() {
        // The top-level list is level 0; a list at level 100 is an error.
        let mods = |k: usize| format!("{}{}", "mod a { ".repeat(k), "}".repeat(k));
        assert!(
            matches!(outline("a.rs", mods(99).as_bytes()), Outline::Decls(_)),
            "99 levels of mod"
        );
        assert_eq!(
            outline("a.rs", mods(100).as_bytes()),
            Outline::ParseError,
            "100 levels of mod"
        );
    }

    #[test]
    fn deep_types_paths_and_token_trees_do_not_overflow_the_stack() {
        // A regression check: none of these recurse in the classification.
        let n = 50_000;
        for src in [
            format!("impl {}B{} {{}}\n", "A<".repeat(n), ">".repeat(n)),
            format!("use {}b;\n", "a::".repeat(n)),
            format!("foo!({}{});\n", "(".repeat(n), ")".repeat(n)),
        ] {
            let head: String = src.chars().take(40).collect();
            match outline_on_small_stack(src) {
                Outline::Decls(_) => {}
                other => panic!("expected Decls for {head:?}, got {other:?}"),
            }
        }
    }
}
