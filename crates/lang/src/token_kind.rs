//! What the word at a position is: an identifier, a keyword, a string or a
//! comment (docs/design.md §10 "クリックの対象と待っている間の印", Issue #1028).
//!
//! The server answers `token-kind` with this so the web only asks a language
//! server about words it can resolve. The rules (c1..c4 in the design) work
//! on the smallest tree-sitter node covering the character:
//!
//! - a comment ancestor makes it a comment, unless the word sits inside a
//!   doc-comment link (`[Foo]`, `{@link Foo}`, `@see Foo`, `cref="Foo"`,
//!   ``` ``Foo`` ```), which language servers resolve;
//! - a string ancestor reached before an interpolation makes it a string;
//! - an anonymous leaf shaped like a word is a keyword (`this` and friends
//!   excepted);
//! - anything else, and any failure to tell, is an identifier.

use serde::Serialize;
use tree_sitter::{Node, Parser};

use crate::member;

/// The kind of the word at a position, see [`token_kind`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TokenKind {
    Identifier,
    Keyword,
    String,
    Comment,
}

/// Node kinds that are comments in at least one grammar (`pod` is Perl's).
const COMMENT_KINDS: &[&str] = &[
    "comment",
    "line_comment",
    "block_comment",
    "multiline_comment",
    "doc_comment",
    "pod",
];

/// Node kinds that are the inside of an interpolation (`${x}`, `{x}`, `\(x)`).
const INTERPOLATION_KINDS: &[&str] = &[
    "template_substitution",
    "interpolation",
    "interpolated_expression",
    // Kotlin: `$x` (the `${e}` form is `interpolated_expression`).
    "interpolated_identifier",
];

/// Node kinds that are a string literal as a whole or its content, over the
/// ten grammars. Content nodes sit inside a literal node, so reaching either
/// first means the word is in a string.
const STRING_KINDS: &[&str] = &[
    // Go
    "interpreted_string_literal",
    "interpreted_string_literal_content",
    "raw_string_literal",
    "raw_string_literal_content",
    "rune_literal",
    // TypeScript / JavaScript
    "string",
    "string_fragment",
    "template_string",
    // Rust, C++, Java, C#, Kotlin, Python, Perl
    "string_literal",
    "string_content",
    "raw_string_content",
    "char_literal",
    "character",
    "character_literal",
    "multiline_string_fragment",
    "string_literal_content",
    "verbatim_string_literal",
    "interpolated_string_expression",
    "multiline_string_literal",
    "interpolated_string_literal",
    // Swift
    "line_string_literal",
    "multi_line_string_literal",
    "line_str_text",
    "multi_line_str_text",
];

/// Words an anonymous leaf may be without being a keyword to a language
/// server: it resolves them (Kotlin, Swift and C# make them anonymous).
const SELF_WORDS: &[&str] = &["this", "self", "super", "base", "Self"];

/// What the word at (`line`, `character`) of `src` is, for the language
/// `path`'s extension names. `line` is 1-based, `character` a 0-based count
/// of Unicode scalar values within that line (as in [`member_span`](crate::member_span)).
///
/// [`TokenKind::Identifier`] whenever it can't be told: an extension without
/// a grammar (Markdown included), `src` not clean UTF-8 text, a position
/// outside `src`, a failed parse. A syntax error elsewhere in the file does
/// not stop the answer.
pub fn token_kind(path: &str, src: &[u8], line: u32, character: usize) -> TokenKind {
    let Some(grammar) = crate::language_for(path).and_then(|l| l.grammar()) else {
        return TokenKind::Identifier;
    };
    let Ok(text) = crate::partition::validate_text(src) else {
        return TokenKind::Identifier;
    };
    let Some(offset) = char_offset(text, line, character) else {
        return TokenKind::Identifier;
    };
    member::with_node_at(
        src,
        line,
        character,
        || {
            let mut parser = Parser::new();
            parser.set_language(&grammar).ok()?;
            parser.parse(src, None)
        },
        |_| true,
        |leaf| Some(classify(text, offset, leaf)),
    )
    .unwrap_or(TokenKind::Identifier)
}

/// The byte offset of the character `with_node_at` queries: the character
/// itself, or the last one for a position right after the end of the line.
fn char_offset(text: &str, line: u32, character: usize) -> Option<usize> {
    let row = (line as usize).checked_sub(1)?;
    let mut start = 0;
    let mut line_text = None;
    for (i, l) in text.split('\n').enumerate() {
        if i == row {
            line_text = Some(l);
            break;
        }
        start += l.len() + 1;
    }
    let line_text = line_text?;
    let line_text = line_text.strip_suffix('\r').unwrap_or(line_text);
    match line_text.char_indices().nth(character) {
        Some((byte, _)) => Some(start + byte),
        None if line_text.chars().count() == character => {
            line_text.char_indices().next_back().map(|(b, _)| start + b)
        }
        None => None,
    }
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Whether `s` is shaped like a word: alphanumerics and `_`, not starting
/// with a digit.
fn is_word(s: &str) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if is_word_char(c) && !c.is_ascii_digit())
        && chars.all(is_word_char)
}

/// The byte range of the word around `offset`, or just that character if it
/// is not part of a word.
fn word_range(text: &str, offset: usize) -> (usize, usize) {
    let Some(ch) = text.get(offset..).and_then(|t| t.chars().next()) else {
        return (offset, offset);
    };
    if !is_word_char(ch) {
        return (offset, offset + ch.len_utf8());
    }
    let start = text[..offset]
        .char_indices()
        .rev()
        .take_while(|&(_, c)| is_word_char(c))
        .last()
        .map_or(offset, |(i, _)| i);
    let end = offset
        + text[offset..]
            .char_indices()
            .find(|&(_, c)| !is_word_char(c))
            .map_or(text.len() - offset, |(i, _)| i);
    (start, end)
}

fn classify(text: &str, offset: usize, leaf: Node) -> TokenKind {
    // The first ancestor (the leaf included) that settles it.
    let mut node = leaf;
    let mut came_from: Option<Node> = None;
    loop {
        let kind = node.kind();
        if COMMENT_KINDS.contains(&kind) {
            // The whole comment: Rust nests `doc_comment` in `line_comment`.
            let mut comment = node;
            while let Some(parent) = comment.parent() {
                if COMMENT_KINDS.contains(&parent.kind()) {
                    comment = parent;
                } else {
                    break;
                }
            }
            return if in_doc_link(text, offset, comment) {
                TokenKind::Identifier
            } else {
                TokenKind::Comment
            };
        }
        // Inside an interpolation the word is code: decided below.
        if INTERPOLATION_KINDS.contains(&kind) {
            break;
        }
        if kind == "string_content"
            && came_from.is_some_and(|c| c.is_named() && !c.kind().contains("escape"))
        {
            // Perl: variables sit inside the string's content node.
            break;
        }
        if node.is_named() && STRING_KINDS.contains(&kind) {
            return if string_is_a_reference(text, offset, node) {
                TokenKind::Identifier
            } else {
                TokenKind::String
            };
        }
        came_from = Some(node);
        match node.parent() {
            Some(parent) => node = parent,
            None => break,
        }
    }
    if !leaf.is_named()
        && leaf.child_count() == 0
        && let Some(word) = text.get(leaf.byte_range())
        && is_word(word)
        && !SELF_WORDS.contains(&word)
        // A contextual keyword (C# `file` / `from`, Swift `package` / `lazy`)
        // is an anonymous leaf filling a named `…identifier` node.
        && !leaf.parent().is_some_and(|p| {
            p.is_named() && p.kind().ends_with("identifier") && p.byte_range() == leaf.byte_range()
        })
    {
        return TokenKind::Keyword;
    }
    // Kotlin: the `constructor` of `class C internal constructor(..)` is hidden
    // in an external token, so the smallest node is the `primary_constructor`.
    if leaf.kind() == "primary_constructor" {
        let (start, end) = word_range(text, offset);
        if text.get(start..end) == Some("constructor") {
            return TokenKind::Keyword;
        }
    }
    TokenKind::Identifier
}

/// Node kinds whose string child names a module or a file a language server
/// follows: TS / JS `import … from "…"` and `export … from "…"`, Go's
/// `import_spec`, C / C++ `#include "…"`.
const REFERENCE_PARENTS: &[&str] = &[
    "import_statement",
    "export_statement",
    "import_spec",
    "preproc_include",
];

/// Whether a word in the string `node` (the first string-kind node reached)
/// is still something a language server resolves: the string is an import /
/// include path, or a `{name}` inside a string of a Rust macro
/// (`format!("{x}")`).
fn string_is_a_reference(text: &str, offset: usize, node: Node) -> bool {
    let mut outer = node;
    while let Some(parent) = outer.parent() {
        if STRING_KINDS.contains(&parent.kind()) {
            outer = parent;
        } else {
            break;
        }
    }
    if outer
        .parent()
        .is_some_and(|p| REFERENCE_PARENTS.contains(&p.kind()))
    {
        return true;
    }
    in_macro_string_braces(text, offset, outer)
}

/// Rust: the word at `offset` sits between `{` and `}` of the string `string`
/// (not a `{{` escape), and the string is inside a macro invocation.
fn in_macro_string_braces(text: &str, offset: usize, string: Node) -> bool {
    if string.kind() != "string_literal" {
        return false;
    }
    let mut ancestor = string.parent();
    let mut in_macro = false;
    while let Some(a) = ancestor {
        if a.kind() == "macro_invocation" {
            in_macro = true;
            break;
        }
        ancestor = a.parent();
    }
    if !in_macro {
        return false;
    }
    let (word_start, word_end) = word_range(text, offset);
    let Some(word) = text.get(word_start..word_end) else {
        return false;
    };
    if !is_word(word) {
        return false;
    }
    let (Some(before), Some(after)) = (
        text.get(string.start_byte()..word_start),
        text.get(word_end..string.end_byte()),
    ) else {
        return false;
    };
    // Walk the string up to the word, pairing braces: `{{` / `}}` are escapes.
    let b = before.as_bytes();
    let mut open = false;
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'{' if b.get(i + 1) == Some(&b'{') && !open => i += 1,
            b'{' => open = true,
            b'}' if !open && b.get(i + 1) == Some(&b'}') => i += 1,
            b'}' => open = false,
            _ => {}
        }
        i += 1;
    }
    open && after.contains('}')
}

/// Whether the word at `offset`, inside `comment`, is written in a way
/// language servers follow (the same line only): `[Foo]`, `{@link Foo}` /
/// `{@linkplain Foo}`, `[text](Foo)`, `@see Foo` / `@throws Foo` /
/// `@exception Foo` (any word after it on the line),
/// `cref="Foo"`, ``` ``Foo`` ```, and a word inside the `{…}` type of a JSDoc
/// tag (`@param {Foo} x`, `@type {Map<string, Bar>}`; `@param` / `@type` /
/// `@returns` / `@return` / `@yields` / `@typedef` / `@template` / `@throws` /
/// `@property` / `@prop` / `@arg` / `@argument` / `@extends` / `@augments` /
/// `@implements` / `@this` / `@enum` / `@satisfies`). A nested `{{…}}` is not
/// looked into.
fn in_doc_link(text: &str, offset: usize, comment: Node) -> bool {
    let (word_start, word_end) = word_range(text, offset);
    if word_start == word_end || !text[word_start..word_end].chars().all(is_word_char) {
        return false;
    }
    let start = text[..word_start]
        .rfind('\n')
        .map_or(0, |i| i + 1)
        .max(comment.start_byte())
        .min(word_start);
    let end = text[word_end..]
        .find('\n')
        .map_or(text.len(), |i| word_end + i)
        .min(comment.end_byte())
        .max(word_end);
    let (Some(prefix), Some(suffix)) = (text.get(start..word_start), text.get(word_end..end))
    else {
        return false;
    };

    // `[Foo]`, `[`Foo`]`, `[text][Foo]`
    if let Some(i) = prefix.rfind('[')
        && !prefix[i..].contains(']')
        && let Some(j) = suffix.find(']')
        && !suffix[..j].contains('[')
    {
        return true;
    }
    // `{@link Foo}`, `{@linkplain Foo}`
    if let Some(i) = prefix.rfind("{@link")
        && !prefix[i..].contains('}')
        && suffix.contains('}')
    {
        return true;
    }
    // `[text](Foo)`
    if let Some(i) = prefix.rfind('(')
        && prefix[..i].ends_with(']')
        && !prefix[i..].contains(')')
        && suffix.contains(')')
    {
        return true;
    }
    // `@see Foo`, `@throws Foo`, `@exception Foo`
    for tag in ["@see", "@throws", "@exception"] {
        if let Some(i) = prefix.rfind(tag)
            && prefix[i + tag.len()..].starts_with(char::is_whitespace)
            && !prefix[..i].ends_with(is_word_char)
        {
            return true;
        }
    }
    // `@param {Foo} x`, `@type {Map<string, Bar>}`: the tag, then `{`, on
    // this line, and the word before the matching `}`.
    if let Some(i) = prefix.rfind('{')
        && !prefix[i..].contains('}')
        && suffix.contains('}')
    {
        let before = prefix[..i].trim_end();
        for tag in [
            "@param",
            "@type",
            "@returns",
            "@return",
            "@typedef",
            "@template",
            "@throws",
            "@property",
            "@prop",
            "@arg",
            "@argument",
            "@extends",
            "@augments",
            "@implements",
            "@this",
            "@enum",
            "@satisfies",
            "@yields",
        ] {
            if let Some(head) = before.strip_suffix(tag)
                && !head.ends_with(is_word_char)
            {
                return true;
            }
        }
    }
    // `cref="Foo"`
    if let Some(i) = prefix.rfind("cref=\"")
        && !prefix[i + 6..].contains('"')
        && suffix.contains('"')
    {
        return true;
    }
    // ``Foo``
    prefix.matches("``").count() % 2 == 1 && suffix.contains("``")
}

#[cfg(test)]
mod tests {
    use super::*;
    use TokenKind::{Comment, Identifier, Keyword, String as Str};

    /// The kind at the first character of the `nth` (0-based) occurrence of
    /// `needle` in `src`, converted into the (1-based line, 0-based char)
    /// pair the API takes.
    fn at_nth(path: &str, src: &str, needle: &str, nth: usize) -> TokenKind {
        let off = src
            .match_indices(needle)
            .nth(nth)
            .unwrap_or_else(|| panic!("{needle:?} #{nth} not in {src:?}"))
            .0;
        let before = &src[..off];
        let line = before.matches('\n').count() as u32 + 1;
        let line_start = before.rfind('\n').map_or(0, |i| i + 1);
        token_kind(
            path,
            src.as_bytes(),
            line,
            src[line_start..off].chars().count(),
        )
    }

    fn at(path: &str, src: &str, needle: &str) -> TokenKind {
        at_nth(path, src, needle, 0)
    }

    #[test]
    fn go() {
        let src = "package main\n\n// Foo is [Foo] and see ``Bar`` baz\n/* block Foo */\nfunc main() {\n\ts := \"str\"\n\tr := `raw`\n\tfor i := 0; i < 1; i++ {\n\t\treturn\n\t}\n\tvar n int = nil\n}\n";
        let p = "a.go";
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "func"), Keyword);
        assert_eq!(at(p, src, "str"), Str);
        assert_eq!(at(p, src, "raw"), Str);
        assert_eq!(at(p, src, "is [Foo"), Comment);
        assert_eq!(at(p, src, "Foo]"), Identifier);
        assert_eq!(at(p, src, "Bar"), Identifier);
        assert_eq!(at(p, src, "baz"), Comment);
        assert_eq!(at_nth(p, src, "Foo", 2), Comment);
        // `int` and `nil` are named nodes in Go.
        assert_eq!(at(p, src, "int"), Identifier);
        assert_eq!(at(p, src, "nil"), Identifier);
        assert_eq!(at(p, src, "main()"), Identifier);
        assert_eq!(at(p, src, "main\n"), Identifier);
    }

    #[test]
    fn typescript() {
        let src = "/** Docs {@link Foo} and @see Bar baz */\n// line Foo\nconst s = `a ${x} b`;\nconst t = \"plain\";\nconst u: number = this.x;\nclass A { m(): string { return 'q'; } }\nif (x) { continue; }\nconst v = `k ${typeof y}`;\n";
        let p = "a.ts";
        assert_eq!(at(p, src, "Docs"), Comment);
        assert_eq!(at(p, src, "Foo}"), Identifier);
        assert_eq!(at(p, src, "Bar"), Identifier);
        assert_eq!(at(p, src, "baz"), Identifier);
        assert_eq!(at(p, src, "and"), Comment);
        // JSDoc types in `{…}` after a tag; a bare `{Foo}` is still a comment.
        let jsdoc = "/**\n * @param {Foo} x the Foo\n * @type {Map<string, Bar>}\n * @returns {Promise<Baz>} out\n * plain {Qux} {@link Quux}\n * @param x {Zed}\n * @property {Prop} p\n * @extends {Base}\n */\nfunction f() {}\n";
        assert_eq!(at(p, jsdoc, "Foo}"), Identifier);
        assert_eq!(at_nth(p, jsdoc, "Foo", 1), Comment);
        assert_eq!(at(p, jsdoc, "Map"), Identifier);
        assert_eq!(at(p, jsdoc, "string"), Identifier);
        assert_eq!(at(p, jsdoc, "Bar"), Identifier);
        assert_eq!(at(p, jsdoc, "Baz"), Identifier);
        assert_eq!(at(p, jsdoc, "out"), Comment);
        assert_eq!(at(p, jsdoc, "Qux"), Comment);
        assert_eq!(at(p, jsdoc, "Quux"), Identifier);
        assert_eq!(at(p, jsdoc, "Zed"), Comment);
        assert_eq!(at(p, jsdoc, "Prop"), Identifier);
        assert_eq!(at(p, jsdoc, "Base"), Identifier);
        assert_eq!(at(p, src, "line"), Comment);
        assert_eq!(at(p, src, "x}"), Identifier);
        assert_eq!(at(p, src, "a $"), Str);
        assert_eq!(at(p, src, " b`"), Str);
        assert_eq!(at(p, src, "plain"), Str);
        assert_eq!(at(p, src, "q'"), Str);
        assert_eq!(at(p, src, "number"), Keyword);
        assert_eq!(at(p, src, "string"), Keyword);
        assert_eq!(at(p, src, "this"), Identifier);
        assert_eq!(at(p, src, "continue"), Keyword);
        assert_eq!(at(p, src, "const"), Keyword);
        assert_eq!(at(p, src, "typeof"), Keyword);
        // tsx / js / mjs go through their own grammars
        assert_eq!(
            at("a.tsx", "const a = <b>{c}</b>; return;", "const"),
            Keyword
        );
        assert_eq!(at("a.js", "const s = 'str';", "str"), Str);
        assert_eq!(at("a.js", "function f() { return 1 }", "return"), Keyword);
    }

    #[test]
    fn rust() {
        let src = "/// Doc [`Foo`] and [Foo] x\n//! inner Foo\n// line Foo\n/* block Foo */\nfn main() {\n    let s = \"str\";\n    let r = r#\"raw\"#;\n    let n: i32 = 1;\n    println!(\"hi {x}\");\n    let b = true;\n    let m = self.x; Self::new(); super::x();\n    return;\n}\n";
        let p = "a.rs";
        assert_eq!(at(p, src, "Doc"), Comment);
        assert_eq!(at_nth(p, src, "Foo", 0), Identifier);
        assert_eq!(at_nth(p, src, "Foo", 1), Identifier);
        assert_eq!(at(p, src, "x\n"), Comment);
        assert_eq!(at(p, src, "inner"), Comment);
        assert_eq!(at_nth(p, src, "Foo", 2), Comment);
        assert_eq!(at_nth(p, src, "Foo", 3), Comment);
        assert_eq!(at_nth(p, src, "Foo", 4), Comment);
        assert_eq!(at(p, src, "str"), Str);
        assert_eq!(at(p, src, "raw"), Str);
        // The macro's string stays a string, but a word in `{…}` is code.
        assert_eq!(at(p, src, "hi"), Str);
        assert_eq!(at(p, src, "x}"), Identifier);
        let m = "fn f() { println!(\"{x:?} {{y}} {}\", z); let s = \"{x}\"; }";
        assert_eq!(at(p, m, "x:?"), Identifier);
        assert_eq!(at(p, m, "y}}"), Str);
        assert_eq!(at(p, m, "x}\";"), Str);
        assert_eq!(at(p, src, "i32"), Identifier);
        // `true` is a keyword in a named `boolean_literal`, not an identifier.
        assert_eq!(at(p, src, "true"), Keyword);
        assert_eq!(at(p, src, "let s"), Keyword);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "self"), Identifier);
        assert_eq!(at(p, src, "Self"), Identifier);
        assert_eq!(at(p, src, "super"), Identifier);
        assert_eq!(at(p, src, "println"), Identifier);
        let link = "/// See [text](crate::Quux) and (plain Foo)\nfn f() {}\n";
        assert_eq!(at(p, link, "Quux"), Identifier);
        assert_eq!(at(p, link, "crate"), Identifier);
        assert_eq!(at(p, link, "plain"), Comment);
        assert_eq!(at(p, link, "See"), Comment);
    }

    #[test]
    fn java() {
        let src = "/** Doc {@link Foo} and {@linkplain Bar} @see Baz qux */\n// line Foo\nclass A {\n  int m() { String s = \"str\"; int n = 1; return this.n; }\n  String t = \"\"\"\n     text\n     \"\"\";\n}\n";
        let p = "A.java";
        assert_eq!(at(p, src, "Doc"), Comment);
        assert_eq!(at(p, src, "Foo}"), Identifier);
        assert_eq!(at(p, src, "Bar"), Identifier);
        assert_eq!(at(p, src, "Baz"), Identifier);
        assert_eq!(at(p, src, "qux"), Identifier);
        assert_eq!(at(p, src, "and"), Comment);
        assert_eq!(at(p, src, "line"), Comment);
        assert_eq!(at(p, src, "str"), Str);
        assert_eq!(at(p, src, "text"), Str);
        assert_eq!(at(p, src, "int m"), Keyword);
        assert_eq!(at(p, src, "int n"), Keyword);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "class"), Keyword);
        assert_eq!(at(p, src, "this"), Identifier);
        assert_eq!(at(p, src, "String s"), Identifier);
        let t = "class A {\n  /** @throws IOException when bad\n   * @exception Foo.Bar x */\n  void m() {}\n}\n";
        assert_eq!(at(p, t, "IOException"), Identifier);
        assert_eq!(at(p, t, "when"), Identifier);
        assert_eq!(at(p, t, "Foo"), Identifier);
        assert_eq!(at(p, t, "@throws"), Comment);
    }

    #[test]
    fn kotlin() {
        let src = "/** Doc [Foo] x */\n// line Foo\nfun main() {\n    val s = \"a $x b ${y} c\"\n    val r = \"\"\"raw\"\"\"\n    println(this.x)\n    return\n}\n";
        let p = "a.kt";
        assert_eq!(at(p, src, "Doc"), Comment);
        assert_eq!(at(p, src, "Foo]"), Identifier);
        assert_eq!(at(p, src, "x */"), Comment);
        assert_eq!(at(p, src, "line"), Comment);
        assert_eq!(at(p, src, "a $"), Str);
        assert_eq!(at(p, src, "b $"), Str);
        // `$x` is an `interpolated_identifier`, `${y}` an `interpolated_expression`.
        assert_eq!(at(p, src, "x b"), Identifier);
        assert_eq!(at(p, src, "y}"), Identifier);
        assert_eq!(at(p, src, " c\""), Str);
        assert_eq!(at(p, src, "raw"), Str);
        assert_eq!(at(p, src, "this"), Identifier);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "val s"), Keyword);
        assert_eq!(at(p, src, "println"), Identifier);
        assert_eq!(at("a.kts", "val s = \"q\"", "q"), Str);
        // The primary constructor's keyword is not in the tree.
        let c = "class C internal constructor(d: Int)\nclass A @Inject constructor(x: Int)\nclass B constructor(y: Int)\nclass D(constructor: Int)\n";
        assert_eq!(at(p, c, "constructor(d"), Keyword);
        assert_eq!(at(p, c, "constructor(x"), Keyword);
        assert_eq!(at(p, c, "constructor(y"), Keyword);
        assert_eq!(at(p, c, "internal"), Keyword);
        assert_eq!(at(p, c, "constructor:"), Identifier);
        // fwcd's reading, where it differs from kotlin-ng's.
        let k = "fun f() {\n    val t = true\n    val u = false\n    val c = X::class\n    val s = \"\\$no\"\n    suspend { }\n}\nclass K {\n    companion object { }\n}\n";
        assert_eq!(at(p, k, "true"), Keyword);
        assert_eq!(at(p, k, "false"), Keyword);
        assert_eq!(at(p, k, "class\n"), Keyword);
        assert_eq!(at(p, k, "companion"), Keyword);
        assert_eq!(at(p, k, "object"), Keyword);
        assert_eq!(at(p, k, "no"), Str);
        assert_eq!(at(p, k, "suspend"), Identifier);
        let w = "inline fun <reified T> f(x: Any) {\n    if (x !is Int) {}\n    while (true) { break }\n    while (true) { continue }\n}\n";
        assert_eq!(at(p, w, "reified"), Keyword);
        assert_eq!(at(p, w, "is Int"), Keyword);
        assert_eq!(at(p, w, "break"), Keyword);
        assert_eq!(at(p, w, "continue"), Keyword);
        // A raw string is a `string_literal` too; `$x` in it is an identifier.
        let raw = "val r = \"\"\"line $name and \\$esc\"\"\"\n";
        assert_eq!(at(p, raw, "line"), Str);
        assert_eq!(at(p, raw, "name"), Identifier);
        assert_eq!(at(p, raw, "and"), Str);
    }

    #[test]
    fn swift() {
        let src = "/// Doc ``Foo`` here\n// line Foo\n/* block Foo */\nfunc f() {\n    let s = \"a \\(x) b\"\n    let m = \"\"\"\n    multi\n    \"\"\"\n    let n = nil\n    return self.x\n}\n";
        let p = "a.swift";
        assert_eq!(at(p, src, "Doc"), Comment);
        assert_eq!(at(p, src, "Foo``"), Identifier);
        assert_eq!(at(p, src, "here"), Comment);
        assert_eq!(at_nth(p, src, "Foo", 1), Comment);
        assert_eq!(at_nth(p, src, "Foo", 2), Comment);
        assert_eq!(at(p, src, "a \\"), Str);
        assert_eq!(at(p, src, "x)"), Identifier);
        assert_eq!(at(p, src, " b\""), Str);
        assert_eq!(at(p, src, "multi"), Str);
        assert_eq!(at(p, src, "nil"), Keyword);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "func"), Keyword);
        assert_eq!(at(p, src, "self"), Identifier);
        let c = "func f(package: Int) { let lazy = package; let async = 1 }";
        assert_eq!(at(p, c, "package"), Identifier);
        assert_eq!(at_nth(p, c, "package", 1), Identifier);
        assert_eq!(at(p, c, "lazy"), Identifier);
        assert_eq!(at(p, c, "async"), Identifier);
        assert_eq!(at(p, c, "let"), Keyword);
    }

    #[test]
    fn csharp() {
        let src = "/// <summary>See <see cref=\"Foo\"/> text</summary>\n// line Foo\nclass A { void M() { var s = $\"a {x} b\"; var t = \"plain\"; int n = 1; var u = @\"verb\"; return this.n; base.M(); } }\n";
        let p = "a.cs";
        assert_eq!(at(p, src, "summary"), Comment);
        assert_eq!(at(p, src, "See"), Comment);
        assert_eq!(at(p, src, "Foo\"/"), Identifier);
        assert_eq!(at(p, src, "text"), Comment);
        assert_eq!(at(p, src, "line"), Comment);
        assert_eq!(at(p, src, "a {"), Str);
        assert_eq!(at(p, src, "x}"), Identifier);
        assert_eq!(at(p, src, " b\""), Str);
        assert_eq!(at(p, src, "plain"), Str);
        assert_eq!(at(p, src, "verb"), Str);
        assert_eq!(at(p, src, "int n"), Identifier);
        assert_eq!(at(p, src, "void"), Identifier);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "class"), Keyword);
        assert_eq!(at(p, src, "this"), Identifier);
        assert_eq!(at(p, src, "base"), Identifier);
        // Contextual keywords inside identifiers are identifiers.
        let c = "class A { void M(string file, int group) { var from = file; } }";
        assert_eq!(at(p, c, "file,"), Identifier);
        assert_eq!(at(p, c, "group"), Identifier);
        assert_eq!(at(p, c, "from"), Identifier);
        // `var` as a type is an `implicit_type`, a real keyword.
        assert_eq!(at(p, c, "var"), Keyword);
    }

    #[test]
    fn python() {
        let src = "# comment ``Foo`` bar\ndef f(x):\n    \"\"\"doc string\"\"\"\n    s = f\"a {x} b\"\n    t = 'plain'\n    return self.x\nclass A:\n    pass\n";
        let p = "a.py";
        assert_eq!(at(p, src, "comment"), Comment);
        assert_eq!(at(p, src, "Foo"), Identifier);
        assert_eq!(at(p, src, "bar"), Comment);
        assert_eq!(at(p, src, "doc"), Str);
        assert_eq!(at(p, src, "a {"), Str);
        assert_eq!(at(p, src, "x} b"), Identifier);
        assert_eq!(at(p, src, " b\""), Str);
        assert_eq!(at(p, src, "plain"), Str);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "def"), Keyword);
        assert_eq!(at(p, src, "pass"), Keyword);
        assert_eq!(at(p, src, "self"), Identifier);
        assert_eq!(at("a.pyi", "def f() -> int: ...", "def"), Keyword);
    }

    #[test]
    fn cpp_and_c() {
        let src = "/** doc Foo */\n// line Foo\nint main() { const char* s = \"str\"; auto r = R\"(raw)\"; void* n = nullptr; char c = 'c'; return this->x; }\n";
        let p = "a.cpp";
        assert_eq!(at(p, src, "doc"), Comment);
        assert_eq!(at_nth(p, src, "Foo", 0), Comment);
        assert_eq!(at_nth(p, src, "Foo", 1), Comment);
        assert_eq!(at(p, src, "str"), Str);
        assert_eq!(at(p, src, "raw"), Str);
        assert_eq!(at(p, src, "nullptr"), Keyword);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "const"), Keyword);
        assert_eq!(at(p, src, "int main"), Identifier);
        assert_eq!(at(p, src, "main"), Identifier);
        assert_eq!(at(p, src, "this"), Identifier);
        let c = "// c Foo\nint main(void) { char* s = \"str\"; return 0; }\n";
        assert_eq!(at("a.c", c, "c Foo"), Comment);
        assert_eq!(at("a.c", c, "str"), Str);
        assert_eq!(at("a.c", c, "return"), Keyword);
        assert_eq!(at("a.h", c, "return"), Keyword);
    }

    #[test]
    fn perl() {
        let src = "# comment\n=pod\n\npod Foo text\n\n=cut\nmy $s = \"a $x b @{[ $y ]}\";\nmy $t = 'plain';\nmy $u = qq{q $z};\nreturn $s if 1;\nprint \"x\";\n";
        let p = "a.pl";
        assert_eq!(at(p, src, "comment"), Comment);
        assert_eq!(at(p, src, "pod Foo"), Comment);
        assert_eq!(at(p, src, "Foo"), Comment);
        assert_eq!(at(p, src, "a $"), Str);
        assert_eq!(at(p, src, "x b"), Identifier);
        assert_eq!(at(p, src, "y ]"), Identifier);
        assert_eq!(at(p, src, "plain"), Str);
        assert_eq!(at(p, src, "q $"), Str);
        assert_eq!(at(p, src, "z}"), Identifier);
        assert_eq!(at(p, src, "return"), Keyword);
        assert_eq!(at(p, src, "my $s"), Keyword);
        assert_eq!(at(p, src, "if"), Keyword);
        assert_eq!(at("a.pm", "# c\nsub f { return 1 }", "return"), Keyword);
    }

    #[test]
    fn import_and_include_strings_are_identifiers() {
        let ts = "import a from \"./foo\";\nexport { b } from './bar';\nimport \"./side\";\nconst s = \"./not\";\n";
        assert_eq!(at("a.ts", ts, "foo"), Identifier);
        assert_eq!(at("a.ts", ts, "bar"), Identifier);
        assert_eq!(at("a.ts", ts, "side"), Identifier);
        assert_eq!(at("a.ts", ts, "from"), Keyword);
        assert_eq!(at("a.ts", ts, "not"), Str);
        let js = "import a from \"./foo\";\nexport * from './bar';\n";
        assert_eq!(at("a.js", js, "foo"), Identifier);
        assert_eq!(at("a.js", js, "bar"), Identifier);
        let go = "package m\nimport \"fmt\"\nimport (\n\ta \"os\"\n)\nvar s = \"str\"\n";
        assert_eq!(at("a.go", go, "fmt"), Identifier);
        assert_eq!(at("a.go", go, "os"), Identifier);
        assert_eq!(at("a.go", go, "str"), Str);
        let c = "#include \"foo.h\"\nconst char* s = \"str\";\n";
        assert_eq!(at("a.c", c, "foo"), Identifier);
        assert_eq!(at("a.cpp", c, "foo"), Identifier);
        assert_eq!(at("a.c", c, "str"), Str);
    }

    #[test]
    fn undecidable_is_identifier() {
        let go = "package main\nfunc main() { return }\n";
        // Unsupported extensions, Markdown included.
        assert_eq!(at("a.txt", go, "return"), Identifier);
        assert_eq!(at("README.md", "# return\n", "return"), Identifier);
        assert_eq!(at("noext", go, "return"), Identifier);
        // Outside the text.
        assert_eq!(token_kind("a.go", go.as_bytes(), 0, 0), Identifier);
        assert_eq!(token_kind("a.go", go.as_bytes(), 99, 0), Identifier);
        assert_eq!(token_kind("a.go", go.as_bytes(), 2, 999), Identifier);
        // Not UTF-8, NUL.
        assert_eq!(token_kind("a.go", b"package main\xff\n", 1, 0), Identifier);
        assert_eq!(token_kind("a.go", b"package\0 main\n", 1, 0), Identifier);
        // Empty file.
        assert_eq!(token_kind("a.go", b"", 1, 0), Identifier);
    }

    #[test]
    fn positions_count_scalars_and_tolerate_errors() {
        // Non-ASCII before the word: `character` counts scalars, not bytes.
        let src = "package main\nfunc main() { s := \"日本語\"; return }\n";
        assert_eq!(at("a.go", src, "return"), Keyword);
        assert_eq!(at("a.go", src, "本"), Str);
        // A syntax error elsewhere does not stop the answer.
        let broken = "package main\nfunc main( { return\nfunc g() { s := \"x\" }\n";
        assert_eq!(at("a.go", broken, "x\""), Str);
        // CRLF, and a position right after the last character of the line.
        let crlf = "package main\r\n// c\r\nfunc f() { return }\r\n";
        assert_eq!(at("a.go", crlf, "return"), Keyword);
        assert_eq!(token_kind("a.go", crlf.as_bytes(), 2, 4), Comment);
        // The middle of a keyword.
        assert_eq!(
            token_kind("a.go", b"package main\nfunc f() { return }\n", 2, 14),
            Keyword
        );
    }
}
