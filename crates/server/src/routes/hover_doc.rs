//! Hover doc cleanup (M4 "Markdown" k1, docs/design.md §19, §9 "ホバー", §8) —
//! a Rust port of the former `web/src/lib/hoverMarkdown.ts`'s
//! `parseHoverMarkdown`, moved server-side so the doc prose renders through
//! the same [`serpiff_core::markdown::render`] every other Markdown body
//! in the app goes through (a thread comment's body, docs/design.md §16
//! "スレッド"), instead of the old web-only "```go via Shiki, everything
//! else literal" treatment.
//!
//! [`hover_doc`] turns a language server's raw `hover` `contents` into two
//! pieces:
//! - `signature`: the raw text of the FIRST fence, when it's tagged with
//!   `language`'s own fence tag ([`language_fence_tag`]: `go` for Go,
//!   `typescript` for TypeScript, `rust` for Rust) — `HoverTooltip.tsx`
//!   still highlights this with Shiki itself, same as before. For Rust
//!   only, a leading fence holding just the hovered item's container path
//!   is dropped first ([`drop_rust_container_path_fence`], Issue #164) so
//!   the fence that actually follows it — the real signature — is what
//!   ends up promoted.
//! - `doc`: everything else, cleaned up and rendered. A `---` rule is
//!   dropped for every language — generic hover-formatting cleanup, not
//!   specific to what produced the hover. Every OTHER fence beyond the
//!   first is ALSO dropped, but **only for Go**
//!   ([`extract_signature`]'s `drop_secondary_fences`): that rule exists
//!   for gopls' own TYPE-hover method-list fence (decided 2026-09-19 not
//!   to show), and dropping it for every language would also delete a
//!   TypeScript JSDoc `@example` code block, leaving a dangling
//!   "`*@example*`" behind — so a non-Go language keeps every later fence
//!   as an ordinary code block in `doc` instead. gopls' own trailing
//!   pkg.go.dev link line is dropped too, but ONLY for Go
//!   ([`is_pkg_go_dev_link`]'s call site in [`clean_text_blocks`]) — that
//!   one really is gopls-specific, and stripping it for another language's
//!   hover on the (extremely unlikely) chance its prose happens to mention
//!   such a link would be wrong. All of this happens *before* rendering,
//!   not after — see each helper's own doc for why.
//!
//! Kotlin (Issue #245) has its own extraction path entirely
//! ([`extract_kotlin_signature`], not [`extract_signature`]): kotlin-lsp's
//! signature fence uses FOUR backticks (` ```` kotlin `, handled by
//! [`fence_open`]/[`is_fence_close`] generalized to 3+), and for a Java
//! target it comes AFTER a leading ` ```java ` fence rather than before it
//! — so Kotlin finds the first fence tagged exactly `kotlin` wherever it
//! sits, drops every `java`-tagged fence outright, and ([`clean_text_blocks`])
//! also drops `From package:`/`From class:` lines and defangs any
//! `null`/`command:`/`jar:` inline link ([`defang_kotlin_links`]) to plain
//! text.
//!
//! Java (Issue #269): jdtls's hover goes through the ordinary path (the
//! first ` ```java ` fence is the signature), and only a trailing
//! `Source: ` line is dropped ([`is_jdtls_source_line`]).
//!
//! C# (Issue #335): Roslyn's hover also goes through the ordinary path (the
//! first ` ```csharp ` fence is the signature); its `&nbsp;` in the prose
//! becomes a plain space ([`clean_text_blocks`]).
//!
//! Python (Issue #333): ty's hover goes through the ordinary path (the
//! first ` ```python ` fence is the signature), except that a module, a
//! class at its definition and a typing special form come as an ` ```xml `
//! fence (`<module 'json'>`, `<class 'Greeter'>`); [`python_xml_fence_to_signature`]
//! rewrites such a first fence into a ` ```python ` one (`module json`,
//! `class Greeter`) first. The prose's `&lt;` / `&nbsp;` need no cleanup:
//! the Markdown render decodes them.
//!
//! Perl (Issue #423): perl-lsp's hover goes through the ordinary path (the
//! first ` ```perl ` fence is the signature; the italic lines `*class X*` /
//! `*returns: T*` stay in the doc). A built-in function's hover has nothing
//! but a `*from perlfunc.pod (…)*` line for a body (the system perl has no
//! `perlfunc.pod`), which is no hover at all: `routes::lsp` drops it before
//! this module sees it ([`is_perl_builtin_stub`]).
//!
//! C++ (Issue #334): clangd's hover starts with a `### function \`name\``
//! heading and ends with the declaration, so C++ has its own extraction
//! ([`extract_cpp_signature`]): the LAST fence is the signature (whatever its
//! tag: `cpp`, or `c` / `objective-cpp` for a header clangd reads as another
//! language), cleaned by [`clean_cpp_signature`]; the heading and the
//! `provided by` line are dropped from the prose ([`drop_cpp_hover_heading`]).

use serpiff_core::lsp::LspLanguage;
use serpiff_core::markdown::{self, Rendered};

/// One line-oriented block of `contents`, in source order — the
/// preprocessing step's own view of the text, before any of it reaches
/// [`markdown::render`]. Mirrors the former `HoverSegment`
/// (`web/src/lib/hoverMarkdown.ts`), except a `Code` block always keeps its
/// `lang` even when it won't end up as `signature` (see
/// [`extract_signature`]'s doc: a first fence tagged something other than
/// `go` — never happens in practice — is kept as an ordinary code block in
/// `doc` rather than promoted).
#[derive(Debug, Clone, PartialEq, Eq)]
enum Block {
    Text(Vec<String>),
    Code { lang: String, text: String },
}

/// Splits `contents` into alternating text/```-fenced-code [`Block`]s — the
/// only Markdown construct this preprocessing step itself understands
/// (everything else in a text block is left as literal Markdown for
/// [`markdown::render`] to interpret later, once [`hover_doc`] has decided
/// what's left after dropping fences/rules/links).
///
/// An unterminated fence (no matching closing ``` before the end of the
/// input) runs to the end rather than being dropped — matches
/// `hoverMarkdown.ts`'s `splitFencedBlocks`.
fn split_fenced_blocks(contents: &str) -> Vec<Block> {
    let lines: Vec<&str> = contents.split('\n').collect();
    let mut blocks = Vec::new();
    let mut text_buf: Vec<String> = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        if let Some((ticks, lang)) = fence_open(lines[i]) {
            if !text_buf.is_empty() {
                blocks.push(Block::Text(std::mem::take(&mut text_buf)));
            }
            i += 1;
            let mut code_lines = Vec::new();
            while i < lines.len() && !is_fence_close(lines[i], ticks) {
                code_lines.push(lines[i].to_string());
                i += 1;
            }
            i += 1; // The closing fence, or running off the end for an unterminated one.
            blocks.push(Block::Code {
                lang,
                text: code_lines.join("\n"),
            });
            continue;
        }
        text_buf.push(lines[i].to_string());
        i += 1;
    }
    if !text_buf.is_empty() {
        blocks.push(Block::Text(text_buf));
    }
    blocks
}

/// A fence-open line: THREE OR MORE backticks at the very start of the
/// line, optional whitespace, then at most ONE whitespace-free token, then
/// nothing but whitespace to the end — mirrors `hoverMarkdown.ts`'s own
/// `/^```\s*(\S*)\s*$/`, generalized to any run of 3+ backticks (docs/design.md
/// §8 "Kotlin" → "hover の応答", Issue #245: kotlin-lsp's own signature fence
/// is FOUR backticks, ` ```` kotlin `, not three — CommonMark's own rule for
/// a fenced code block that itself needs to CONTAIN a ``` fence, which
/// kotlin-lsp's markdown renderer evidently applies even though nothing
/// here is nested). Otherwise identical to before: a fence with a
/// multi-word info string (` ```go copy `) does NOT match and is treated as
/// plain text. Returns `(tick count, language tag)` — the tag possibly
/// empty for a bare fence; `None` for anything that isn't 3+ backticks at
/// all.
fn fence_open(line: &str) -> Option<(usize, String)> {
    let ticks = line.chars().take_while(|&c| c == '`').count();
    if ticks < 3 {
        return None;
    }
    let lang = line[ticks..].trim();
    if lang.chars().any(char::is_whitespace) {
        return None;
    }
    Some((ticks, lang.to_string()))
}

/// A fence-close line: `min_ticks` or MORE backticks, possibly surrounded
/// by whitespace, and nothing else — CommonMark's own rule (a closing fence
/// must be at least as long as its opening one), needed now that
/// [`fence_open`] itself accepts 3+ (Issue #245): a stray run of exactly 3
/// backticks inside a 4-backtick-fenced block must NOT close it early.
fn is_fence_close(line: &str, min_ticks: usize) -> bool {
    let trimmed = line.trim();
    let ticks = trimmed.chars().take_while(|&c| c == '`').count();
    ticks >= min_ticks && ticks > 0 && trimmed[ticks..].trim().is_empty()
}

/// `language`'s own fence tag — what a real signature fence for that
/// language is expected to say right after the opening ` ``` `: gopls tags
/// Go's ` ```go `; TypeScript 7's `tsc --lsp --stdio` tags its own
/// ` ```typescript `; kotlin-lsp tags its own ` ````kotlin ` (measured
/// 2026-09-26/2026-09-29 against real hover responses). Used only by
/// [`extract_signature`] — Kotlin's own extraction
/// ([`extract_kotlin_signature`]) reads this same tag string directly
/// rather than going through that function (see its own doc for why).
fn language_fence_tag(language: LspLanguage) -> &'static str {
    match language {
        LspLanguage::Go => "go",
        LspLanguage::TypeScript => "typescript",
        LspLanguage::Rust => "rust",
        LspLanguage::Kotlin => "kotlin",
        // sourcekit-lsp tags its fences ` ```swift ` (measured 2026-09-29,
        // Issue #246).
        LspLanguage::Swift => "swift",
        // jdtls tags its signature fence ` ```java ` (Issue #269).
        LspLanguage::Java => "java",
        // Roslyn tags its signature fence ` ```csharp ` (Issue #335).
        LspLanguage::CSharp => "csharp",
        // ty tags its signature fence ` ```python ` (Issue #333).
        LspLanguage::Python => "python",
        // clangd tags it ` ```cpp ` (` ```c ` / ` ```objective-cpp ` for a
        // header read as another language); C++ never goes through
        // [`extract_signature`] (Issue #334, [`extract_cpp_signature`]).
        LspLanguage::Cpp => "cpp",
        // perl-lsp tags its signature fence ` ```perl ` (Issue #423).
        LspLanguage::Perl => "perl",
    }
}

/// Whether `contents` is perl-lsp's hover for a built-in function without a
/// `perlfunc.pod` to read: nothing (surrounding whitespace aside) but one
/// `*from perlfunc.pod (…)*` line (docs/design.md §8 "Perl" → "hover の応答").
pub(crate) fn is_perl_builtin_stub(contents: &str) -> bool {
    let text = contents.trim();
    !text.contains('\n')
        && text
            .strip_prefix("*from perlfunc.pod (")
            .is_some_and(|rest| rest.ends_with(")*"))
}

/// ty's hover for a module, a class at its definition and a typing special
/// form puts a Python-repr-like `<kind 'name'>` in an ` ```xml ` fence
/// (`<module 'json'>`, `<class 'Greeter'>`, `<special-form 'typing.Optional'>`,
/// `<types.UnionType special-form 'int | None'>`; docs/design.md §8 "Python"
/// → "hover の応答"). When the FIRST fence is such an `xml` fence, it becomes a
/// ` ```python ` fence reading `module json` / `class Greeter` /
/// `special-form typing.Optional` / `special-form int | None` (the last word of
/// the part before the quote is the kind), so the ordinary signature
/// extraction promotes it. Anything else is left alone.
fn python_xml_fence_to_signature(mut blocks: Vec<Block>) -> Vec<Block> {
    let Some(Block::Code { lang, text }) =
        blocks.iter_mut().find(|b| matches!(b, Block::Code { .. }))
    else {
        return blocks;
    };
    if lang != "xml" {
        return blocks;
    }
    if text.trim().contains('\n') {
        return blocks;
    }
    let Some(inner) = text
        .trim()
        .strip_prefix('<')
        .and_then(|t| t.strip_suffix('>'))
    else {
        return blocks;
    };
    let (Some(open), Some(close)) = (inner.find('\''), inner.rfind('\'')) else {
        return blocks;
    };
    if close <= open {
        return blocks;
    }
    let Some(kind) = inner[..open].split_whitespace().last() else {
        return blocks;
    };
    let name = &inner[open + 1..close];
    *text = format!("{kind} {name}");
    *lang = "python".to_string();
    blocks
}

/// Drops blank lines at the start and end of every [`Block::Code`] —
/// Swift only (Issue #246): sourcekit-lsp's second fence under `## Multiple
/// results` starts with an empty line (`` ```swift\n\ninit(x: Double) ``),
/// which would otherwise render as a blank first line in the tooltip's code
/// block.
fn trim_blank_code_lines(blocks: Vec<Block>) -> Vec<Block> {
    blocks
        .into_iter()
        .map(|block| match block {
            Block::Code { lang, text } => Block::Code {
                lang,
                text: text.trim_matches(['\n', '\r']).to_string(),
            },
            text => text,
        })
        .collect()
}

/// sourcekit-lsp's hover over an initializer call (`Point(x: 1, y: 2)`,
/// Issue #246) resolves to BOTH the type and the `init`, and says so with a
/// leading `## Multiple results` heading before the two fences (separated
/// by `---`). The heading is noise in a tooltip — dropped here, Swift only
/// (docs/design.md §8 "Swift" → "応答の掃除"), before anything else runs, so
/// the type's fence becomes the first fence (the signature) and the `init`
/// fence stays in `doc` as an ordinary code block, same as any other later
/// fence. Only a heading at the very start (after blank lines) counts.
fn drop_swift_multiple_results_heading(contents: &str) -> &str {
    let trimmed = contents.trim_start_matches(['\n', '\r']);
    let (first_line, rest) = trimmed.split_once('\n').unwrap_or((trimmed, ""));
    if first_line.trim_end() == "## Multiple results" {
        rest
    } else {
        contents
    }
}

/// Whether `text` is nothing but a Rust item path (`serpiff_core::lsp`,
/// `alloc::string`, ...): a single line built only of `[A-Za-z0-9_:#]`
/// characters (the `#` for a raw-identifier segment like `r#type`) — see
/// [`drop_rust_container_path_fence`].
fn is_rust_container_path(text: &str) -> bool {
    !text.is_empty()
        && !text.contains('\n')
        && text.chars().all(|c| {
            // `#` too (Issue #164 review "b6"): a raw-identifier path
            // segment (`r#type`, `r#fn`, ...) is a real, if rare, Rust
            // module-path component — this is a single-line whitelist
            // heuristic already, not a real parser.
            c.is_ascii_alphanumeric() || c == '_' || c == ':' || c == '#'
        })
}

/// rust-analyzer's hover shape (docs/design.md §8, Issue #164, real
/// samples): an OPTIONAL first fence holding only the hovered item's
/// container path (`` ```rust\nserpiff_core::lsp\n``` ``), immediately
/// followed by a second fence with the actual signature. Left alone,
/// [`extract_signature`]'s generic "first fence tagged the language's own
/// tag is the signature" rule would promote the container-path fence
/// itself instead. This drops that leading fence, Rust only, BEFORE
/// [`extract_signature`] ever runs — so whatever fence comes right after it
/// becomes the "first" one that generic logic finds and promotes, same as
/// any other language's real signature fence.
///
/// A no-op unless the first [`Block::Code`] found is tagged `rust`, its
/// text is [`is_rust_container_path`], AND a second [`Block::Code`]
/// **immediately follows it — only blank lines (if any) in between, and in
/// particular never a `---` rule** (Issue #164 review "a2"). That last
/// part is what a plain "is there a later fence anywhere" check gets
/// wrong for a PRIMITIVE/keyword hover (`str`, `fn`, ...): its first fence
/// is ALSO just a bare, path-shaped word (`` ```rust\nstr\n``` ``), but
/// it's followed by a `---` rule, several paragraphs of docs, and only
/// THEN a real code EXAMPLE fence (e.g.
/// `` ```rust\nlet hello_world = "Hello, World!";\n``` ``) — that example
/// must stay an ordinary code block in `doc`, not get promoted to
/// `signature` in place of the (correct) `str`. A locals hover
/// (`` ```rust\nlet e: Error\n``` ``, another real sample) has no second
/// fence at all either way, so its lone fence is left for
/// [`extract_signature`] to promote normally, exactly like every other
/// language's single-fence hover.
fn drop_rust_container_path_fence(blocks: Vec<Block>) -> Vec<Block> {
    let Some(first_code_index) = blocks.iter().position(|b| matches!(b, Block::Code { .. })) else {
        return blocks;
    };
    let is_container_path = matches!(
        &blocks[first_code_index],
        Block::Code { lang, text } if lang == "rust" && is_rust_container_path(text)
    );
    if !is_container_path {
        return blocks;
    }
    // Walk forward from just after the first fence: any `Text` block in
    // the way must be nothing but blank lines (so, in particular, no
    // `---` line and no real prose) for the next `Code` block to count as
    // "immediately follows".
    let mut next = first_code_index + 1;
    while let Some(Block::Text(lines)) = blocks.get(next) {
        if !lines.iter().all(|line| line.trim().is_empty()) {
            return blocks;
        }
        next += 1;
    }
    if !matches!(blocks.get(next), Some(Block::Code { .. })) {
        return blocks;
    }
    blocks
        .into_iter()
        .enumerate()
        .filter_map(|(i, block)| (i != first_code_index).then_some(block))
        .collect()
}

/// Splits `blocks` into `(signature, rest)`:
/// - The FIRST [`Block::Code`] becomes `signature` (its raw text) when
///   tagged with `language`'s own fence tag ([`language_fence_tag`]) — a
///   language server always tags a real signature this way in practice.
/// - **Go only**: every OTHER `Code` block (a TYPE hover's secondary
///   method-list fence, say) is dropped outright, matching
///   `hoverMarkdown.ts`'s `dropSecondaryCodeFences` (decided 2026-09-19:
///   not worth showing, even now that `doc` can render more than plain
///   text) — this is a gopls-specific quirk, not a generic Markdown rule
///   (see this module's own doc for why dropping it for every language
///   would be wrong: it would eat a TypeScript JSDoc `@example` fence too).
///   Every other language instead keeps every later `Code` block in `rest`,
///   same as a `Text` block.
/// - When the first `Code` block ISN'T tagged with `language`'s own tag,
///   there is no `signature` at all; that block is instead kept in `rest`
///   as an ordinary code block, same as any other non-signature fence.
/// - `rest` keeps every `Text` block, in order, regardless of where they
///   sat relative to the extracted/dropped code blocks.
fn extract_signature(blocks: Vec<Block>, language: LspLanguage) -> (Option<String>, Vec<Block>) {
    let Some(first_code_index) = blocks.iter().position(|b| matches!(b, Block::Code { .. })) else {
        return (None, blocks);
    };
    let expected_tag = language_fence_tag(language);
    let is_signature =
        matches!(&blocks[first_code_index], Block::Code { lang, .. } if lang == expected_tag);
    // Only gopls' hover shape actually needs a secondary fence dropped
    // (its TYPE hover's method list) — every other language keeps them.
    let drop_secondary_fences = language == LspLanguage::Go;

    let mut signature = None;
    let mut rest = Vec::with_capacity(blocks.len());
    for (i, block) in blocks.into_iter().enumerate() {
        match block {
            Block::Code { text, .. } if i == first_code_index && is_signature => {
                signature = Some(text);
            }
            Block::Code { .. } if i != first_code_index && drop_secondary_fences => {
                // A secondary fence — dropped (Go only, see above).
            }
            other => rest.push(other),
        }
    }
    (signature, rest)
}

/// Kotlin's own signature extraction (docs/design.md §8 "Kotlin" → "hover
/// の応答", Issue #245) — NOT [`extract_signature`], which assumes the
/// signature is always the FIRST code block: kotlin-lsp's own hover for a
/// Java target puts a ` ```java ` fence BEFORE the real (4-backtick)
/// ` ````kotlin ` signature fence (`From class: […](…)`, then the `java`
/// fence, then `---`, doc, then the `kotlin` fence — this module's own doc
/// / docs/design.md §8's real samples). So this instead finds the FIRST
/// block tagged EXACTLY `"kotlin"` — wherever it sits — and promotes THAT
/// one; every ` ```java ` fence is dropped outright (never kept in `doc`
/// either, unlike `extract_signature`'s Go/TypeScript secondary fences).
/// Text blocks (including whatever came before the promoted fence) are left
/// entirely alone here — [`clean_text_blocks`]'s Kotlin-only rules
/// (dropping `From package:`/`From class:` lines, defanging `null`/
/// `command:`/`jar:` links) handle those.
fn extract_kotlin_signature(blocks: Vec<Block>) -> (Option<String>, Vec<Block>) {
    let signature_index = blocks
        .iter()
        .position(|b| matches!(b, Block::Code { lang, .. } if lang == "kotlin"));
    let mut signature = None;
    let mut rest = Vec::with_capacity(blocks.len());
    for (i, block) in blocks.into_iter().enumerate() {
        match block {
            Block::Code { text, .. } if Some(i) == signature_index => {
                signature = Some(text);
            }
            Block::Code { ref lang, .. } if lang == "java" => {
                // Dropped outright — never shown as `signature` or as an
                // ordinary code block in `doc`.
            }
            other => rest.push(other),
        }
    }
    (signature, rest)
}

/// clangd's hover (docs/design.md §8 "C++" → "hover の応答", Issue #334) is, in
/// order: a `### function \`clamp\`` heading, a `provided by …` line (only for
/// a symbol from an include), a `---` rule, `→ \`int\`` and `Parameters:` with
/// its list, the doc comment, another `---`, and the declaration in a fence
/// whose first line says where the symbol lives (`// In namespace geo`).
///
/// The LAST fence is the signature, whatever its tag (clangd tags it by the
/// language it read the file as); every earlier fence is a code block of the
/// doc comment and stays in the prose.
fn extract_cpp_signature(blocks: Vec<Block>) -> (Option<String>, Vec<Block>) {
    let Some(last_code_index) = blocks.iter().rposition(|b| matches!(b, Block::Code { .. })) else {
        return (None, blocks);
    };
    let mut signature = None;
    let mut rest = Vec::with_capacity(blocks.len());
    for (i, block) in blocks.into_iter().enumerate() {
        match block {
            Block::Code { text, .. } if i == last_code_index => {
                let cleaned = clean_cpp_signature(&text);
                signature = (!cleaned.is_empty()).then_some(cleaned);
            }
            other => rest.push(other),
        }
    }
    (signature, rest)
}

/// The signature fence of a clangd hover without its context line and access
/// specifiers: a first line `// In namespace geo` / `// In Shape` (where the
/// symbol lives) is dropped, and `public:` / `protected:` / `private:` are
/// removed from the start of a line (clangd writes `public: double
/// scaled(double k) const`; a line of the specifier alone goes away).
fn clean_cpp_signature(text: &str) -> String {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.first().is_some_and(|l| l.starts_with("// In ")) {
        lines.remove(0);
    }
    let cleaned: Vec<String> = lines
        .into_iter()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            for specifier in ["public:", "protected:", "private:"] {
                if let Some(rest) = trimmed.strip_prefix(specifier) {
                    let rest = rest.trim_start();
                    return (!rest.is_empty()).then(|| rest.to_string());
                }
            }
            Some(line.to_string())
        })
        .collect();
    cleaned.join("\n").trim_matches(['\n', '\r']).to_string()
}

/// Drops the `### function \`name\`` heading (the first non-blank line of the
/// first text block) and a `provided by …` line right after it from a clangd
/// hover (Issue #334): the signature band says what the symbol is, and the
/// location line says where it is. Everything else (`→ \`int\``, `Parameters:`,
/// `Type:` / `Size:` lines, the doc comment) stays.
fn drop_cpp_hover_heading(blocks: Vec<Block>) -> Vec<Block> {
    let mut blocks = blocks;
    let Some(Block::Text(lines)) = blocks.first_mut() else {
        return blocks;
    };
    let Some(heading) = lines.iter().position(|l| !l.trim().is_empty()) else {
        return blocks;
    };
    if !lines[heading].starts_with("### ") {
        return blocks;
    }
    lines.remove(heading);
    if let Some(next) = lines.iter().position(|l| !l.trim().is_empty())
        && lines[next].trim_start().starts_with("provided by ")
    {
        lines.remove(next);
    }
    blocks
}

/// Cleans every [`Block::Text`] in `blocks`: drops a `---`-style horizontal
/// rule ([`is_horizontal_rule`], every language), for Go only a trailing
/// pkg.go.dev link ([`is_pkg_go_dev_link`] — see this module's own doc for
/// why that one's Go-specific), and for Kotlin only a `From package:`/`From
/// class:` line ([`is_kotlin_from_line`], docs/design.md §8 "Kotlin" →
/// "hover の応答") — done here, on the raw Markdown lines, rather than after
/// rendering: once rendered, the rule is an `<hr>` and the link is inside an
/// `<a>` inside a `<p>`, both far messier to recognize and strip from HTML
/// than from source text. Kotlin's remaining lines are then also run
/// through [`defang_kotlin_links`] (any inline `[text](target)` whose
/// `target` is `null`/`command:…`/`jar:…` becomes just `text`) — unlike the
/// rule/link-line drops above, this can fire in the MIDDLE of an otherwise
/// kept line (a stdlib hover's doc prose linking to its own source in a
/// `jar:` URI), so it can't be expressed as a whole-line filter. Then
/// collapses blank-line runs ([`collapse_blank_runs`]) and drops any block
/// left with nothing at all — e.g. a block that held only the pkg.go.dev
/// link. A [`Block::Code`] (the one kept, non-signature-tagged first fence
/// — see [`extract_signature`]) passes through untouched: rule/link
/// stripping is a text-prose concern only.
fn clean_text_blocks(blocks: Vec<Block>, language: LspLanguage) -> Vec<Block> {
    let mut out = Vec::with_capacity(blocks.len());
    for block in blocks {
        match block {
            Block::Text(lines) => {
                let kept: Vec<String> = lines
                    .into_iter()
                    .filter(|l| {
                        !is_horizontal_rule(l)
                            && !(language == LspLanguage::Go && is_pkg_go_dev_link(l))
                            && !(language == LspLanguage::Kotlin && is_kotlin_from_line(l))
                            && !(language == LspLanguage::Java && is_jdtls_source_line(l))
                    })
                    .map(|l| match language {
                        LspLanguage::Kotlin => defang_kotlin_links(&l),
                        LspLanguage::CSharp => csharp_nbsp_to_spaces(&l),
                        _ => l,
                    })
                    .collect();
                let collapsed = collapse_blank_runs(kept);
                if !collapsed.is_empty() {
                    out.push(Block::Text(collapsed));
                }
            }
            code => out.push(code),
        }
    }
    out
}

/// Roslyn writes indentation and the space next to inline code as `&nbsp;`
/// (docs/design.md §8 "C#" → "hover の応答"). A run at the start of the line
/// becomes U+00A0 characters (four plain spaces would make an indented code
/// block; U+00A0 is not Markdown whitespace), the others plain spaces. The
/// backslash escapes (`\.`) are left for the Markdown render to remove.
fn csharp_nbsp_to_spaces(line: &str) -> String {
    const NBSP: &str = "&nbsp;";
    let mut rest = line;
    let mut out = String::with_capacity(line.len());
    while let Some(after) = rest.strip_prefix(NBSP) {
        out.push('\u{a0}');
        rest = after;
    }
    // A line of nothing but `&nbsp;`s (and a hard break's spaces) is an empty line.
    if rest.trim_matches(' ').is_empty() {
        return String::new();
    }
    out.push_str(&rest.replace(NBSP, " "));
    out
}

/// jdtls's trailing source-link line (docs/design.md §8 "Java" → "hover の
/// 応答", Issue #269) — `Source: *[project](file:///…#13)*` — dropped, since
/// the tooltip takes no pointer events and the location line already says
/// where the declaration is. Only that exact shape (`Source: *[` at the start
/// of the line, after leading whitespace): a Javadoc line such as `Source:
/// RFC 3986` stays.
fn is_jdtls_source_line(line: &str) -> bool {
    line.trim_start().starts_with("Source: *[")
}

/// A `From package:`/`From class:` line — kotlin-lsp prefixes a Java
/// target's hover with one of these (docs/design.md §8 "Kotlin" → "hover
/// の応答", real sample: `` From class: [`demo.JavaGreeter`](command:…) ``),
/// dropped entirely rather than kept as prose. Checked at the start of the
/// line, after trimming leading whitespace — kotlin-lsp has never been
/// observed to indent it, but this is cheap insurance against a leading
/// space same as this module's other line-shape checks.
fn is_kotlin_from_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    trimmed.starts_with("From package:") || trimmed.starts_with("From class:")
}

/// Replaces every inline Markdown link `[text](target)` in `line` whose
/// `target` is exactly `null`, or starts with `command:` or `jar:`, with
/// just its `text` (link syntax and all removed) — docs/design.md §8
/// "Kotlin" → "hover の応答": kotlin-lsp's own doc prose links to things
/// serpiff's hover tooltip has no way to follow (it takes no pointer
/// events at all — same reasoning `is_pkg_go_dev_link`'s doc gives for Go)
/// — a `command:jetbrains.navigateToLocation?…` IDE command, a bare `null`
/// (no target at all, e.g. `` [`demo`](null) ``), or a `jar:///…-sources.jar!/…`
/// path into a dependency's sources. Any OTHER link (an ordinary `https://`
/// one) is left alone. A narrow, non-nested `[…](…)` scan (first `]`, then
/// an immediately-following `(`, then the first `)`) — enough for every
/// real sample this module has seen, same "not a real parser" tradeoff
/// [`is_pkg_go_dev_link`] already makes for a whole-line link.
fn defang_kotlin_links(line: &str) -> String {
    let mut result = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(open_bracket) = rest.find('[') {
        result.push_str(&rest[..open_bracket]);
        let candidate = &rest[open_bracket..];
        match parse_markdown_link(candidate) {
            Some((text, target, consumed)) if is_disabled_kotlin_link_target(target) => {
                result.push_str(text);
                rest = &candidate[consumed..];
            }
            Some((_, _, _)) | None => {
                // Not a link this rule touches (or not a link at all) —
                // keep the `[` itself and resume scanning right after it,
                // so a later real `[...](...)` on the same line is still
                // found.
                result.push('[');
                rest = &candidate[1..];
            }
        }
    }
    result.push_str(rest);
    result
}

/// Parses one Markdown link `[text](target)` starting at `s[0] == '['` —
/// returns `(text, target, byte length of the whole "[...](...)" span)`, or
/// `None` if `s` doesn't start with a well-formed one (no matching `]`, no
/// `(` immediately after it, or no closing `)`). Deliberately simple (no
/// support for a `]`/`)` nested inside `text`/`target`): every real
/// kotlin-lsp sample this rule targets has neither.
fn parse_markdown_link(s: &str) -> Option<(&str, &str, usize)> {
    let close_bracket = s.find(']')?;
    if s.as_bytes().get(close_bracket + 1) != Some(&b'(') {
        return None;
    }
    let paren_start = close_bracket + 2;
    let close_paren_offset = s[paren_start..].find(')')?;
    let end = paren_start + close_paren_offset + 1;
    Some((
        &s[1..close_bracket],
        &s[paren_start..paren_start + close_paren_offset],
        end,
    ))
}

/// Whether `target` (an inline link's own destination) should be defanged
/// by [`defang_kotlin_links`] — see that function's own doc.
fn is_disabled_kotlin_link_target(target: &str) -> bool {
    target == "null" || target.starts_with("command:") || target.starts_with("jar:")
}

/// Leading/trailing blank lines go, and a run of them inside collapses to
/// one — mirrors `hoverMarkdown.ts`'s `collapseBlankRuns`. Unlike the web
/// version (which only ever ran this on a block that had just lost a line
/// to `dropPkgGoDevLinks`/a dropped fence), this always runs: the output
/// feeds a real Markdown renderer now, which treats one blank line and
/// three blank lines identically anyway, so there's no reason to preserve
/// the distinction just because nothing happened to be dropped nearby.
fn collapse_blank_runs(lines: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for line in lines {
        let blank = line.trim().is_empty();
        if blank && (out.is_empty() || out.last().is_some_and(|l| l.trim().is_empty())) {
            continue;
        }
        out.push(line);
    }
    while out.last().is_some_and(|l| l.trim().is_empty()) {
        out.pop();
    }
    out
}

/// A Markdown horizontal rule (`---`, `***`, `___`, with optional
/// surrounding whitespace) — mirrors `hoverMarkdown.ts`'s
/// `isHorizontalRule`. gopls puts one between the signature and the doc
/// comment; `HoverTooltip.module.css` already draws that boundary as a
/// hairline under the signature band, so the characters themselves are
/// dropped rather than rendered as an actual `<hr>`.
fn is_horizontal_rule(line: &str) -> bool {
    let trimmed = line.trim();
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !matches!(first, '-' | '*' | '_') {
        return false;
    }
    trimmed.len() >= 3 && trimmed.chars().all(|c| c == first)
}

/// gopls ends a hover with a link to the symbol's page on pkg.go.dev, e.g.
/// `` [`greet.Hello` on pkg.go.dev](https://pkg.go.dev/example.com/m/greet#Hello) ``
/// — mirrors `hoverMarkdown.ts`'s `isPkgGoDevLink`. Dropped rather than
/// rendered: unlike a thread comment's body, the hover tooltip takes no
/// pointer events at all, so the link could never be followed anyway.
fn is_pkg_go_dev_link(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with('[') || !trimmed.ends_with(')') {
        return false;
    }
    // Greedy, like the ported regex's `\[.*\]\(...\)`: the LAST `](` in the
    // line is where the link text ends and the URL begins.
    let Some(split_at) = trimmed.rfind("](") else {
        return false;
    };
    let url = &trimmed[split_at + 2..trimmed.len() - 1];
    // The URL's HOST must be pkg.go.dev — matches the ported regex's
    // `https?:\/\/pkg\.go\.dev\/` (scheme, then that literal host, right
    // after it) exactly. `contains("pkg.go.dev/")` (an earlier version of
    // this check) was too loose: it also matched a link that merely
    // MENTIONS pkg.go.dev somewhere later in its URL, e.g.
    // `https://github.com/golang/go/issues?q=pkg.go.dev/` — a link ABOUT
    // pkg.go.dev, not one that points there, which this function must
    // leave alone (2026-09-22, review fix c6).
    let after_scheme = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    after_scheme.is_some_and(|rest| rest.starts_with("pkg.go.dev/"))
}

/// Turns a hover's raw `contents` into `(signature, doc)` for the request's
/// own `language` — see this module's own doc comment for the shape of
/// each.
///
/// `doc` is `None` when nothing is left to render after all the above
/// cleanup — e.g. a hover that was nothing but a signature fence, or a
/// fence plus a now-dropped pkg.go.dev link with no other prose.
pub(crate) fn hover_doc(
    contents: &str,
    language: LspLanguage,
) -> (Option<String>, Option<Rendered>) {
    let contents = if language == LspLanguage::Swift {
        drop_swift_multiple_results_heading(contents)
    } else {
        contents
    };
    let blocks = split_fenced_blocks(contents);
    let blocks = if language == LspLanguage::Swift {
        trim_blank_code_lines(blocks)
    } else {
        blocks
    };
    let blocks = if language == LspLanguage::Rust {
        drop_rust_container_path_fence(blocks)
    } else {
        blocks
    };
    let blocks = if language == LspLanguage::Python {
        python_xml_fence_to_signature(blocks)
    } else {
        blocks
    };
    let (signature, rest) = if language == LspLanguage::Kotlin {
        extract_kotlin_signature(blocks)
    } else if language == LspLanguage::Cpp {
        extract_cpp_signature(drop_cpp_hover_heading(blocks))
    } else {
        extract_signature(blocks, language)
    };
    let rest = clean_text_blocks(rest, language);

    if rest.is_empty() {
        return (signature, None);
    }

    // Blocks are re-joined into one Markdown string, separated by a blank
    // line each — `markdown::render` treats that the same as any other
    // inter-block gap, regardless of exactly how many blank lines
    // separated them in the original `contents`.
    let remaining_markdown = rest
        .into_iter()
        .map(|block| match block {
            Block::Text(lines) => lines.join("\n"),
            Block::Code { lang, text } => format!("```{lang}\n{text}\n```"),
        })
        .collect::<Vec<_>>()
        .join("\n\n");

    (signature, Some(markdown::render(&remaining_markdown)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serpiff_core::markdown::Segment;

    /// Concatenates every `Html` segment's sanitized HTML in `doc`, for
    /// substring assertions — tests here care whether particular text/tags
    /// made it through, not the exact byte-for-byte HTML comrak/ammonia
    /// produce (covered by `serpiff_core::markdown`'s own tests).
    fn doc_html(doc: &Option<Rendered>) -> String {
        doc.as_ref()
            .map(|r| {
                r.segments
                    .iter()
                    .filter_map(|s| match s {
                        Segment::Html { html } => Some(html.as_str()),
                        Segment::Code { .. } => None,
                    })
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default()
    }

    #[test]
    fn a_single_go_block_with_no_surrounding_text_is_just_a_signature() {
        let (signature, doc) = hover_doc("```go\nfunc Foo()\n```", LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("func Foo()"));
        assert!(doc.is_none());
    }

    #[test]
    fn a_go_block_followed_by_a_doc_comment_renders_the_doc() {
        let contents = "```go\nfunc Foo(x int) string\n```\nFoo does the thing.\n\nSee also Bar.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("func Foo(x int) string"));
        let html = doc_html(&doc);
        assert!(html.contains("Foo does the thing."), "{html}");
        assert!(html.contains("See also Bar."), "{html}");
    }

    #[test]
    fn text_before_and_after_the_signature_fence_both_reach_doc() {
        let (signature, doc) = hover_doc("before\n```go\ncode\n```\nafter", LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("code"));
        let html = doc_html(&doc);
        assert!(html.contains("before"), "{html}");
        assert!(html.contains("after"), "{html}");
    }

    #[test]
    fn a_multi_line_signature_preserves_blank_lines_verbatim() {
        let (signature, _doc) =
            hover_doc("```go\nfunc Foo() {\n\n\treturn\n}\n```", LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("func Foo() {\n\n\treturn\n}"));
    }

    #[test]
    fn plain_text_with_no_fences_has_no_signature_but_renders_as_doc() {
        let (signature, doc) = hover_doc("just some prose", LspLanguage::Go);
        assert!(signature.is_none());
        assert!(doc_html(&doc).contains("just some prose"));
    }

    #[test]
    fn an_empty_string_has_neither_signature_nor_doc() {
        let (signature, doc) = hover_doc("", LspLanguage::Go);
        assert!(signature.is_none());
        assert!(doc.is_none());
    }

    #[test]
    fn a_fence_with_no_language_tag_has_no_signature_and_is_kept_in_doc_as_code() {
        let (signature, doc) = hover_doc("```\nplain fenced\n```", LspLanguage::Go);
        assert!(signature.is_none());
        let doc = doc.expect("something is left to render");
        assert_eq!(
            doc.segments,
            vec![Segment::Code {
                lang: None,
                text: "plain fenced".to_string(),
                start_line: 1,
                end_line: 3,
            }]
        );
    }

    #[test]
    fn an_unterminated_fence_runs_to_the_end_as_the_signature() {
        let (signature, doc) = hover_doc("```go\nfunc Foo()", LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("func Foo()"));
        assert!(doc.is_none());
    }

    #[test]
    fn inline_emphasis_and_links_are_actually_rendered_now() {
        // Unlike the old web-only treatment (literal pass-through), `doc`
        // now goes through a real Markdown renderer — this is the whole
        // point of moving rendering server-side (docs/design.md §19).
        let (_signature, doc) = hover_doc(
            "**bold** and [a link](https://example.com)",
            LspLanguage::Go,
        );
        let html = doc_html(&doc);
        assert!(html.contains("<strong"), "{html}");
        assert!(html.contains(">bold</strong>"), "{html}");
        assert!(html.contains("href=\"https://example.com\""), "{html}");
    }

    #[test]
    fn drops_the_trailing_pkg_go_dev_link_gopls_appends() {
        let contents = [
            "```go",
            "func Hello(name string) string",
            "```",
            "",
            "Hello returns a greeting.",
            "",
            "[`greet.Hello` on pkg.go.dev](https://pkg.go.dev/example.com/m/greet#Hello)",
        ]
        .join("\n");
        let (signature, doc) = hover_doc(&contents, LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("func Hello(name string) string"));
        let html = doc_html(&doc);
        assert!(html.contains("Hello returns a greeting."), "{html}");
        assert!(!html.contains("pkg.go.dev"), "{html}");
    }

    #[test]
    fn leaves_an_ordinary_link_alone() {
        let (_signature, doc) = hover_doc(
            "See [the docs](https://example.com/x) for more.",
            LspLanguage::Go,
        );
        let html = doc_html(&doc);
        assert!(html.contains("example.com/x"), "{html}");
    }

    #[test]
    fn keeps_a_link_that_merely_mentions_pkg_go_dev_in_its_url() {
        // Review fix c6: `is_pkg_go_dev_link` must check the URL's HOST,
        // not just look for the substring "pkg.go.dev/" anywhere in it —
        // this link points at github.com, not pkg.go.dev.
        let contents = "[issue](https://github.com/golang/go/issues?q=pkg.go.dev/)";
        let (_signature, doc) = hover_doc(contents, LspLanguage::Go);
        let html = doc_html(&doc);
        assert!(html.contains("github.com/golang/go/issues"), "{html}");
    }

    #[test]
    fn drops_a_block_that_held_nothing_but_the_pkg_go_dev_link() {
        let contents = "```go\nfunc F()\n```\n\n[`F` on pkg.go.dev](https://pkg.go.dev/x#F)";
        let (signature, doc) = hover_doc(contents, LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("func F()"));
        assert!(doc.is_none());
    }

    #[test]
    fn drops_the_rule_between_signature_and_doc() {
        let contents = [
            "```go",
            "func Hello()",
            "```",
            "",
            "---",
            "",
            "Hello greets.",
        ]
        .join("\n");
        let (signature, doc) = hover_doc(&contents, LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("func Hello()"));
        let html = doc_html(&doc);
        assert!(!html.contains("---"), "{html}");
        assert!(!html.contains("<hr"), "{html}");
        assert!(html.contains("Hello greets."), "{html}");
    }

    #[test]
    fn collapses_a_run_of_blank_lines() {
        let contents = [
            "```go", "func F()", "```", "", "---", "", "One.", "", "", "", "Two.", "", "",
        ]
        .join("\n");
        let (_signature, doc) = hover_doc(&contents, LspLanguage::Go);
        let html = doc_html(&doc);
        assert!(html.contains("One."), "{html}");
        assert!(html.contains("Two."), "{html}");
    }

    #[test]
    fn leaves_a_rule_looking_line_inside_a_fence_alone() {
        let (signature, _doc) = hover_doc("```go\n// ---\nfunc F()\n```", LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("// ---\nfunc F()"));
    }

    #[test]
    fn drops_a_trailing_method_list_fence_keeping_the_doc_between() {
        let contents = [
            "```go",
            "type Mutex struct{}",
            "```",
            "A Mutex is a mutual exclusion lock.",
            "```go",
            "func (m *Mutex) Lock()",
            "func (m *Mutex) Unlock()",
            "```",
        ]
        .join("\n");
        let (signature, doc) = hover_doc(&contents, LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("type Mutex struct{}"));
        let html = doc_html(&doc);
        assert!(
            html.contains("A Mutex is a mutual exclusion lock."),
            "{html}"
        );
        assert!(!html.contains("Lock()"), "{html}");
        assert!(!html.contains("Unlock()"), "{html}");
    }

    #[test]
    fn a_hover_with_only_one_fence_is_unchanged() {
        let (signature, doc) = hover_doc(
            "```go\nfunc Foo()\n```\nFoo does the thing.",
            LspLanguage::Go,
        );
        assert_eq!(signature.as_deref(), Some("func Foo()"));
        assert!(doc_html(&doc).contains("Foo does the thing."));
    }

    #[test]
    fn drops_a_method_fence_with_no_prose_between_it_and_the_signature() {
        let (signature, doc) = hover_doc(
            "```go\ntype T struct{}\n```\n```go\nfunc (t T) M()\n```",
            LspLanguage::Go,
        );
        assert_eq!(signature.as_deref(), Some("type T struct{}"));
        assert!(doc.is_none());
    }

    #[test]
    fn drops_a_block_left_with_nothing_but_blanks_after_trimming() {
        let contents = [
            "```go",
            "type Mutex struct{}",
            "```",
            "",
            "```go",
            "func (m *Mutex) Lock()",
            "```",
        ]
        .join("\n");
        let (signature, doc) = hover_doc(&contents, LspLanguage::Go);
        assert_eq!(signature.as_deref(), Some("type Mutex struct{}"));
        assert!(doc.is_none());
    }

    // -- TypeScript (docs/design.md §8, Issue #40 stage 1) ----------------

    /// A hover shaped like TypeScript 7's `tsc --lsp --stdio` actually
    /// returns (measured 2026-09-26, `serpiff`'s own `web/`): a single
    /// ` ```typescript ` fence with the signature, then JSDoc prose as
    /// plain Markdown — no `---` rule, no secondary fence.
    #[test]
    fn a_typescript_fence_becomes_the_signature() {
        let contents = "```typescript\n(alias) function useCodeTokens(text: string, lang: string | null, theme: Theme): ShikiLine[] | null\n```\nTokenizes `text` as `lang` for `theme`, off the render path.";
        let (signature, doc) = hover_doc(contents, LspLanguage::TypeScript);
        assert_eq!(
            signature.as_deref(),
            Some(
                "(alias) function useCodeTokens(text: string, lang: string | null, theme: Theme): ShikiLine[] | null"
            )
        );
        let html = doc_html(&doc);
        assert!(html.contains("Tokenizes"), "{html}");
    }

    #[test]
    fn a_go_tagged_fence_is_not_a_signature_for_a_typescript_request() {
        // `extract_signature` must check the fence tag against the
        // REQUESTED language, not just take "some fence" as the signature
        // — a stray ```go fence in a TypeScript hover's own prose (however
        // unlikely) must not be promoted; it's kept in `doc` as an ordinary
        // code block instead (a `Segment::Code`, not HTML — see
        // `doc_html`'s own doc for why it only looks at `Segment::Html`).
        let (signature, doc) = hover_doc("```go\nfunc Foo()\n```\nprose", LspLanguage::TypeScript);
        assert!(signature.is_none());
        let doc = doc.expect("something is left to render");
        assert!(
            doc.segments.iter().any(|s| matches!(
                s,
                Segment::Code { lang: Some(lang), text, .. }
                    if lang == "go" && text == "func Foo()"
            )),
            "{:?}",
            doc.segments
        );
        let html = doc_html(&Some(doc));
        assert!(html.contains("prose"), "{html}");
    }

    #[test]
    fn a_typescript_tagged_fence_is_not_a_signature_for_a_go_request() {
        let (signature, doc) =
            hover_doc("```typescript\nfunction f()\n```\nprose", LspLanguage::Go);
        assert!(signature.is_none());
        assert!(doc_html(&doc).contains("prose"));
    }

    #[test]
    fn horizontal_rules_are_still_dropped_for_typescript() {
        // Generic cleanup (docs/design.md §8: "keep what is generic
        // generic") applies to every language, not just Go.
        let contents = "```typescript\nfunction f()\n```\n\n---\n\nDoc text.";
        let (signature, doc) = hover_doc(contents, LspLanguage::TypeScript);
        assert_eq!(signature.as_deref(), Some("function f()"));
        let html = doc_html(&doc);
        assert!(!html.contains("<hr"), "{html}");
        assert!(html.contains("Doc text."), "{html}");
    }

    #[test]
    fn secondary_fences_are_kept_for_typescript() {
        // Unlike Go (`drops_a_trailing_method_list_fence_keeping_the_doc_between`
        // below), dropping every fence past the first is a gopls-specific
        // quirk (its TYPE hover's method list) — for TypeScript, a second
        // fence is ordinary doc content and must survive.
        let contents = "```typescript\nclass Foo\n```\nprose\n```typescript\nmethod()\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::TypeScript);
        assert_eq!(signature.as_deref(), Some("class Foo"));
        let doc = doc.expect("something is left to render");
        let html = doc_html(&Some(doc.clone()));
        assert!(html.contains("prose"), "{html}");
        assert!(
            doc.segments.iter().any(|s| matches!(
                s,
                Segment::Code { lang: Some(lang), text, .. }
                    if lang == "typescript" && text == "method()"
            )),
            "expected the second fence to survive as a code block: {:?}",
            doc.segments
        );
    }

    #[test]
    fn a_jsdoc_example_fence_is_kept_for_typescript() {
        // r2 review fix: `extract_signature` dropping every fence past the
        // first for ALL languages used to delete a JSDoc `@example` code
        // block outright, leaving a dangling "*@example*" line with no
        // code under it. Both an `@example` section's own ```ts block and
        // a later ```tsx block must survive intact.
        let contents = [
            "```typescript",
            "function useCodeTokens(text: string): ShikiLine[] | null",
            "```",
            "Tokenizes `text` off the render path.",
            "",
            "@example",
            "```ts",
            "useCodeTokens(\"const x = 1\", \"ts\")",
            "```",
            "",
            "Also works for TSX:",
            "",
            "```tsx",
            "<Foo />",
            "```",
        ]
        .join("\n");
        let (signature, doc) = hover_doc(&contents, LspLanguage::TypeScript);
        assert_eq!(
            signature.as_deref(),
            Some("function useCodeTokens(text: string): ShikiLine[] | null")
        );
        let doc = doc.expect("something is left to render");
        let html = doc_html(&Some(doc.clone()));
        assert!(html.contains("Tokenizes"), "{html}");
        assert!(html.contains("@example"), "{html}");
        assert!(html.contains("Also works for TSX"), "{html}");
        assert!(
            doc.segments.iter().any(|s| matches!(
                s,
                Segment::Code { lang: Some(lang), text, .. }
                    if lang == "ts" && text == "useCodeTokens(\"const x = 1\", \"ts\")"
            )),
            "expected the @example ```ts block to survive: {:?}",
            doc.segments
        );
        assert!(
            doc.segments.iter().any(|s| matches!(
                s,
                Segment::Code { lang: Some(lang), text, .. }
                    if lang == "tsx" && text == "<Foo />"
            )),
            "expected the trailing ```tsx block to survive: {:?}",
            doc.segments
        );
    }

    #[test]
    fn a_pkg_go_dev_looking_link_is_kept_for_typescript() {
        // pkg.go.dev cleanup is Go-specific (this module's own doc): a
        // TypeScript hover's prose keeps such a link untouched, unlike Go's
        // `drops_the_trailing_pkg_go_dev_link_gopls_appends` above.
        let contents = [
            "```typescript",
            "function f()",
            "```",
            "",
            "[`f` on pkg.go.dev](https://pkg.go.dev/x#f)",
        ]
        .join("\n");
        let (signature, doc) = hover_doc(&contents, LspLanguage::TypeScript);
        assert_eq!(signature.as_deref(), Some("function f()"));
        assert!(doc_html(&doc).contains("pkg.go.dev"));
    }

    // -- Rust (docs/design.md §8, Issue #164) ------------------------------

    #[test]
    fn a_rust_container_path_fence_is_dropped_and_the_next_fence_becomes_the_signature() {
        let contents = "\n```rust\nserpiff_core::lsp\n```\n\n```rust\npub fn language_for_path(path: &str) -> Option<LspLanguage>\n```\n\n---\n\nThe language `path` belongs to, per [`LspLanguage::matches`], or `None`.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(
            signature.as_deref(),
            Some("pub fn language_for_path(path: &str) -> Option<LspLanguage>")
        );
        let html = doc_html(&doc);
        assert!(!html.contains("serpiff_core::lsp"), "{html}");
        assert!(html.contains("The language"), "{html}");
    }

    #[test]
    fn a_rust_local_hover_with_only_one_fence_is_promoted_as_usual() {
        let (signature, doc) = hover_doc("\n```rust\nlet e: Error\n```", LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("let e: Error"));
        assert!(doc.is_none());
    }

    #[test]
    fn a_rust_impl_hover_keeps_the_secondary_fence_and_multi_line_signature() {
        // Unlike Go, a fence past the signature is ordinary doc content for
        // Rust too (`drop_secondary_fences` is Go-only) — there isn't one
        // here (the container-path fence is dropped outright, not kept),
        // but the promoted signature itself is multi-line and the `T =
        // Error`/doc prose around the rules must survive.
        let contents = "\n```rust\nalloc::string\n```\n\n```rust\nimpl<T> ToString for T\nfn to_string(&self) -> String\nwhere\n    // Bounds from impl:\n    T: fmt::Display + ?Sized,\n```\n\n---\n\n`T` = `Error`\n\n---\n\nConverts the given value to a `String`.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(
            signature.as_deref(),
            Some(
                "impl<T> ToString for T\nfn to_string(&self) -> String\nwhere\n    // Bounds from impl:\n    T: fmt::Display + ?Sized,"
            )
        );
        let html = doc_html(&doc);
        assert!(!html.contains("alloc::string"), "{html}");
        assert!(html.contains('T'), "{html}");
        assert!(html.contains("Converts the given value"), "{html}");
    }

    #[test]
    fn a_rust_container_path_fence_with_no_second_fence_is_kept_and_promoted() {
        // The "drop the container path" rule only fires when a second fence
        // actually follows it — otherwise there is nothing else to promote,
        // so the lone fence (however path-shaped its text looks) is treated
        // like any other single-fence hover.
        let (signature, doc) = hover_doc("```rust\nserpiff_core::lsp\n```", LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("serpiff_core::lsp"));
        assert!(doc.is_none());
    }

    #[test]
    fn rust_does_not_get_gos_pkg_go_dev_cleanup() {
        let contents = "```rust\nfn f()\n```\n\n[`f` on pkg.go.dev](https://pkg.go.dev/x#f)";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("fn f()"));
        assert!(doc_html(&doc).contains("pkg.go.dev"));
    }

    // Issue #164 review "a2": these two are real rust-analyzer hover
    // shapes (captured against 1.98.1) for a PRIMITIVE and a KEYWORD —
    // both have a first fence that's ALSO just a bare, path-shaped word
    // (`str`, `fn`), immediately followed by a `---` rule, paragraphs of
    // prose, and only THEN a real code EXAMPLE fence. The naive "is there
    // a later fence at all" check used to promote that example to
    // `signature` instead of the primitive/keyword itself.

    #[test]
    fn a_rust_primitive_hover_keeps_str_as_the_signature_not_the_later_doc_example() {
        let contents = "\n```rust\nstr\n```\n\n---\n\nString slices.\n\n*[See also the `std::str` module](crate::str).*\n\nThe `str` type, also called a 'string slice', is the most primitive string\ntype.\n\n# Basic Usage\n\nString literals are string slices:\n\n```rust\nlet hello_world = \"Hello, World!\";\n```\n\nHere we have declared a string slice initialized with a string literal.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("str"));
        let doc = doc.expect("doc prose and the example fence should survive");
        let html = doc_html(&Some(doc.clone()));
        assert!(html.contains("String slices"), "{html}");
        assert!(
            doc.segments.iter().any(|s| matches!(
                s,
                Segment::Code { lang: Some(lang), text, .. }
                    if lang == "rust" && text.contains("hello_world")
            )),
            "expected the example fence to survive as a code block: {:?}",
            doc.segments
        );
    }

    #[test]
    fn a_rust_keyword_hover_keeps_fn_as_the_signature_not_the_later_doc_example() {
        let contents = "\n```rust\nfn\n```\n\n---\n\nA function or function pointer.\n\nFunctions are the primary way code is executed within Rust.\n\n```rust\nfn standalone_function() {\n    // code\n}\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("fn"));
        let doc = doc.expect("doc prose and the example fence should survive");
        let html = doc_html(&Some(doc.clone()));
        assert!(html.contains("function pointer"), "{html}");
        assert!(
            doc.segments.iter().any(|s| matches!(
                s,
                Segment::Code { lang: Some(lang), text, .. }
                    if lang == "rust" && text.contains("standalone_function")
            )),
            "expected the example fence to survive as a code block: {:?}",
            doc.segments
        );
    }

    #[test]
    fn a_rust_container_path_fence_followed_by_prose_before_the_second_fence_is_kept() {
        // The generalized case behind the two tests above: ANY non-blank
        // text between the two fences — not just a `---` rule — must also
        // prevent the skip.
        let contents =
            "```rust\nserpiff_core::lsp\n```\nSome prose in between.\n```rust\nsignature\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("serpiff_core::lsp"));
        let doc = doc.expect("prose and the second fence should survive");
        assert!(doc_html(&Some(doc.clone())).contains("Some prose in between"));
        assert!(
            doc.segments.iter().any(|s| matches!(
                s,
                Segment::Code { lang: Some(lang), text, .. }
                    if lang == "rust" && text == "signature"
            )),
            "{:?}",
            doc.segments
        );
    }

    #[test]
    fn a_rust_container_path_fence_with_a_raw_identifier_segment_is_still_dropped() {
        // Issue #164 review "b6": `r#type`/`r#fn`/... are real (if rare)
        // module-path segments.
        let contents = "```rust\nr#type::helper\n```\n\n```rust\npub fn helper()\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("pub fn helper()"));
        assert!(!doc_html(&doc).contains("r#type"));
    }

    // -- Java (docs/design.md §8, Issue #269) -------------------------------
    // The sample is verbatim from the 2026-09-29 real-jdtls measurement (a
    // `MarkedString[]` flattened by `normalize_hover_contents`).

    #[test]
    fn a_java_method_hover_promotes_the_java_fence_and_drops_the_source_line() {
        let contents = "```java\nString Greeter.greet(String name)\n```\n\nGreets by name.\n\n* **Parameters:**\n  * **name**\n\nSource: *[wt_d369f083](file:///tmp/wt/src/main/java/demo/Greeter.java#13)*";
        let (signature, doc) = hover_doc(contents, LspLanguage::Java);
        assert_eq!(
            signature.as_deref(),
            Some("String Greeter.greet(String name)")
        );
        let html = doc_html(&doc);
        assert!(html.contains("Greets by name."), "{html}");
        assert!(html.contains("Parameters:"), "{html}");
        assert!(!html.contains("Source:"), "{html}");
        assert!(!html.contains("file:///"), "{html}");
    }

    #[test]
    fn a_java_hover_with_only_a_signature_has_no_doc() {
        let (signature, doc) = hover_doc("```java\nint x\n```", LspLanguage::Java);
        assert_eq!(signature.as_deref(), Some("int x"));
        assert!(doc.is_none());
    }

    #[test]
    fn a_java_source_line_only_goes_for_java() {
        let (_signature, doc) = hover_doc("Source: see the manual.", LspLanguage::Go);
        assert!(doc_html(&doc).contains("Source: see the manual."));
        let (_signature, doc) = hover_doc("Source: *[proj](file:///x#1)*", LspLanguage::Java);
        assert!(doc.is_none());
    }

    #[test]
    fn a_javadoc_source_line_is_kept_for_java() {
        let (_signature, doc) = hover_doc(
            "```java\nint f()\n```\n\nSource: RFC 3986\n\nSource: *[p](file:///x#1)*",
            LspLanguage::Java,
        );
        let html = doc_html(&doc);
        assert!(html.contains("Source: RFC 3986"), "{html}");
        assert!(!html.contains("file:///"), "{html}");
    }

    #[test]
    fn is_jdtls_source_line_needs_the_prefix_at_the_line_start() {
        assert!(is_jdtls_source_line("Source: *[p](file:///x#1)*"));
        assert!(!is_jdtls_source_line("Source: RFC 3986"));
        assert!(!is_jdtls_source_line("The Source: of the value"));
        assert!(!is_jdtls_source_line("Sources are listed"));
    }

    // -- Kotlin (docs/design.md §8, Issue #245) -----------------------------
    // Every sample below is verbatim from the 2026-09-29 real-kotlin-lsp
    // measurements this section of design.md records.

    #[test]
    fn a_plain_kotlin_function_hover_promotes_the_four_backtick_fence() {
        let contents = "Computes the area.\n````kotlin\nfun area(s: Shape): Int\n````\n";
        let (signature, doc) = hover_doc(contents, LspLanguage::Kotlin);
        assert_eq!(signature.as_deref(), Some("fun area(s: Shape): Int"));
        assert!(doc_html(&doc).contains("Computes the area."));
    }

    #[test]
    fn a_java_method_hover_drops_the_java_fence_and_the_from_class_line() {
        let contents = "From class: [`demo.JavaGreeter`](command:jetbrains.navigateToLocation?%5B%E2%80%A6%5D)\n```java\npublic String greet(\n    String name\n)\n```\n\n---\n\n Greets someone.\n````kotlin\nopen fun greet(name: String?): String?\n````\n";
        let (signature, doc) = hover_doc(contents, LspLanguage::Kotlin);
        assert_eq!(
            signature.as_deref(),
            Some("open fun greet(name: String?): String?")
        );
        let html = doc_html(&doc);
        assert!(html.contains("Greets someone."), "{html}");
        assert!(!html.contains("From class"), "{html}");
        assert!(!html.contains("public String greet"), "{html}");
        assert!(!html.contains("command:"), "{html}");
    }

    #[test]
    fn a_java_class_hover_drops_the_java_fence_and_the_from_package_line() {
        let contents = "From package: [`demo`](null)\n```java\npublic class JavaGreeter\n```\n\n---\n\n A Java greeter.\n````kotlin\nopen class JavaGreeter\n````\n";
        let (signature, doc) = hover_doc(contents, LspLanguage::Kotlin);
        assert_eq!(signature.as_deref(), Some("open class JavaGreeter"));
        let html = doc_html(&doc);
        assert!(html.contains("A Java greeter."), "{html}");
        assert!(!html.contains("From package"), "{html}");
        assert!(!html.contains("public class JavaGreeter"), "{html}");
    }

    #[test]
    fn a_stdlib_hover_defangs_the_jar_link_to_plain_text() {
        let contents = "Returns a list containing the results of applying the given [transform](jar:///Users/x/kotlin-stdlib-2.2.20-sources.jar!/commonMain/generated/_Collections.kt#1562,42) function\nto each element in the original collection.\n\n\n````kotlin\ninline fun <T, R> Iterable<T>.map(transform: (T) -> R): List<R>\n````\n";
        let (signature, doc) = hover_doc(contents, LspLanguage::Kotlin);
        assert_eq!(
            signature.as_deref(),
            Some("inline fun <T, R> Iterable<T>.map(transform: (T) -> R): List<R>")
        );
        let html = doc_html(&doc);
        assert!(
            html.contains("applying the given transform function"),
            "{html}"
        );
        assert!(!html.contains("jar:"), "{html}");
    }

    #[test]
    fn a_bare_null_link_becomes_plain_text() {
        let (_signature, doc) = hover_doc("See [`demo`](null) for more.", LspLanguage::Kotlin);
        let html = doc_html(&doc);
        assert!(html.contains("demo"), "{html}");
        assert!(!html.contains("null"), "{html}");
    }

    #[test]
    fn an_ordinary_https_link_is_left_alone_for_kotlin() {
        let (_signature, doc) = hover_doc(
            "See [the docs](https://example.com/x) for more.",
            LspLanguage::Kotlin,
        );
        let html = doc_html(&doc);
        assert!(html.contains("example.com/x"), "{html}");
    }

    #[test]
    fn a_three_backtick_kotlin_fence_is_still_promoted() {
        // Not every kotlin-lsp hover necessarily uses four backticks — the
        // generalized fence matching (3+) must still accept the ordinary
        // three-backtick case.
        let (signature, _doc) = hover_doc("```kotlin\nval x: Int\n```", LspLanguage::Kotlin);
        assert_eq!(signature.as_deref(), Some("val x: Int"));
    }

    #[test]
    fn horizontal_rules_are_dropped_for_kotlin_too() {
        let contents = "````kotlin\nfun f()\n````\n\n---\n\nDoc text.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Kotlin);
        assert_eq!(signature.as_deref(), Some("fun f()"));
        let html = doc_html(&doc);
        assert!(!html.contains("<hr"), "{html}");
        assert!(html.contains("Doc text."), "{html}");
    }

    #[test]
    fn is_kotlin_from_line_recognizes_both_prefixes() {
        assert!(is_kotlin_from_line(
            "From class: [`demo.JavaGreeter`](null)"
        ));
        assert!(is_kotlin_from_line("From package: [`demo`](null)"));
        assert!(!is_kotlin_from_line("From a friend, hello."));
    }

    #[test]
    fn defang_kotlin_links_leaves_an_ordinary_link_alone() {
        assert_eq!(
            defang_kotlin_links("see [docs](https://example.com)"),
            "see [docs](https://example.com)"
        );
    }

    #[test]
    fn defang_kotlin_links_strips_command_null_and_jar_targets() {
        assert_eq!(defang_kotlin_links("[a](command:x)"), "a");
        assert_eq!(defang_kotlin_links("[a](null)"), "a");
        assert_eq!(defang_kotlin_links("[a](jar:///x.jar!/y.kt)"), "a");
    }

    #[test]
    fn defang_kotlin_links_handles_multiple_links_on_one_line() {
        assert_eq!(
            defang_kotlin_links("[a](jar:///x) and [b](https://example.com)"),
            "a and [b](https://example.com)"
        );
    }

    // -- C# (docs/design.md §8, Issue #335) ---------------------------------

    #[test]
    fn a_csharp_hover_promotes_the_csharp_fence_and_turns_nbsp_into_spaces() {
        // A real Roslyn response (2026-09-30): hard line breaks (two
        // trailing spaces), `\.` escapes, `&nbsp;` as indentation and after
        // inline code.
        let contents = "```csharp\nstring Greeter.Greet(string name) (+ 1 overload)\n```\n  \nGreets name\\.  \n  \nReturns:  \n&nbsp;&nbsp;The greeting, e\\.g\\.&nbsp;`Hi`\\.  \n";
        let (signature, doc) = hover_doc(contents, LspLanguage::CSharp);
        assert_eq!(
            signature.as_deref(),
            Some("string Greeter.Greet(string name) (+ 1 overload)")
        );
        let html = doc_html(&doc);
        assert!(html.contains("Greets name."), "{html}");
        // Mid-line: a plain space. The leading run stays non-breaking
        // (serialized as an entity).
        assert!(html.contains("e.g. "), "{html}");
        assert!(html.contains("&nbsp;&nbsp;The greeting"), "{html}");
    }

    #[test]
    fn csharp_leading_nbsp_runs_stay_non_breaking_spaces_and_the_others_become_spaces() {
        assert_eq!(
            csharp_nbsp_to_spaces("&nbsp;&nbsp;&nbsp;&nbsp;deep&nbsp;`x`&nbsp;end"),
            "\u{a0}\u{a0}\u{a0}\u{a0}deep `x` end"
        );
        assert_eq!(csharp_nbsp_to_spaces("no entities"), "no entities");
        assert_eq!(csharp_nbsp_to_spaces("&nbsp;&nbsp;"), "");
        assert_eq!(csharp_nbsp_to_spaces("&nbsp;&nbsp;  "), "");
        // Four of them are still no code block after the render.
        let (_signature, doc) = hover_doc(
            "```csharp\nint f()\n```\n  \nReturns:  \n&nbsp;&nbsp;&nbsp;&nbsp;four  \n",
            LspLanguage::CSharp,
        );
        let html = doc_html(&doc);
        assert!(!html.contains("<pre"), "{html}");
        assert!(html.contains("four"), "{html}");
    }

    #[test]
    fn a_csharp_hover_with_only_a_signature_has_no_doc() {
        let (signature, doc) = hover_doc(
            "```csharp\nstring Greeter.Name { get; set; }\n```\n  \n",
            LspLanguage::CSharp,
        );
        assert_eq!(
            signature.as_deref(),
            Some("string Greeter.Name { get; set; }")
        );
        assert!(doc.is_none());
    }

    #[test]
    fn nbsp_is_only_replaced_for_csharp() {
        let (_signature, doc) = hover_doc("a&nbsp;b", LspLanguage::Java);
        assert!(doc_html(&doc).contains("nbsp") || doc_html(&doc).contains('\u{a0}'));
    }

    // -- Perl (Issue #423, docs/design.md §8 "Perl" → "hover の応答") ---------

    #[test]
    fn a_perl_fence_is_the_signature_and_italic_lines_stay_in_the_doc() {
        let contents = "```perl\nsub greet($self, $other)\n```\n\n*class My::Greeter*\n\n*returns: String*\n\nSays hello.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Perl);
        assert_eq!(signature.as_deref(), Some("sub greet($self, $other)"));
        let html = doc_html(&doc);
        assert!(html.contains(">class My::Greeter</em>"), "{html}");
        assert!(html.contains(">returns: String</em>"), "{html}");
        assert!(html.contains("Says hello."), "{html}");
    }

    #[test]
    fn only_a_lone_perlfunc_line_is_a_perl_builtin_stub() {
        for text in [
            "*from perlfunc.pod (perl 5.34.1 (runtime))*",
            "\n  *from perlfunc.pod (perl 5.34.1 (runtime))*\n\n",
        ] {
            assert!(is_perl_builtin_stub(text), "{text:?}");
        }
        for text in [
            "",
            "```perl\nprint\n```\n\n*from perlfunc.pod (x)*",
            "*from perlfunc.pod (x)*\n\nprint LIST",
            "*class X*",
        ] {
            assert!(!is_perl_builtin_stub(text), "{text:?}");
        }
    }

    #[test]
    fn the_perlfunc_line_alone_is_kept_for_other_languages() {
        let (_, doc) = hover_doc("*from perlfunc.pod (x)*", LspLanguage::Python);
        assert!(doc.is_some());
    }

    // -- Python (Issue #333,docs/design.md §8 "Python" → "hover の応答") ------

    #[test]
    fn a_python_hover_promotes_the_python_fence_and_renders_the_google_style_doc() {
        // A real ty hover over `g.greet`.
        let contents = "```python\nbound method Greeter.greet(other: str) -> str\n```\n---\nSay hello.\n\n## Arguments\n**other**  \nwho to greet.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Python);
        assert_eq!(
            signature.as_deref(),
            Some("bound method Greeter.greet(other: str) -> str")
        );
        let html = doc_html(&doc);
        assert!(html.contains("Say hello."), "{html}");
        assert!(html.contains("who to greet."), "{html}");
        assert!(!html.contains("<hr"), "{html}");
    }

    #[test]
    fn a_python_module_hover_becomes_a_module_signature() {
        // A real ty hover over `import json` (the doc cut short): `&lt;` and
        // `&nbsp;` are decoded by the Markdown render, and the doctest fences
        // (11 backticks) stay code blocks.
        let contents = "```xml\n<module 'json'>\n```\n---\nJSON &lt;https://json.org&gt; is a subset of  \n  \nEncoding:    \n```````````python\n    >>> import json\n    >>> json.dumps(1)\n\n```````````\nThis exports:  \n&nbsp;&nbsp;- all functions";
        let (signature, doc) = hover_doc(contents, LspLanguage::Python);
        assert_eq!(signature.as_deref(), Some("module json"));
        let html = doc_html(&doc);
        assert!(html.contains("JSON &lt;<a"), "{html}");
        assert!(!html.contains("&amp;lt;"), "{html}");
        assert!(!html.contains("&amp;nbsp;"), "{html}");
        let rendered = doc.expect("doc");
        assert!(rendered.segments.iter().any(|s| matches!(
            s,
            Segment::Code { lang: Some(lang), text, .. }
                if lang == "python" && text.contains(">>> import json")
        )));
    }

    #[test]
    fn a_python_module_hover_with_no_doc_has_only_the_signature() {
        let (signature, doc) = hover_doc("```xml\n<module 'pkg'>\n```", LspLanguage::Python);
        assert_eq!(signature.as_deref(), Some("module pkg"));
        assert!(doc.is_none());
    }

    #[test]
    fn a_python_class_and_special_form_hover_become_signatures() {
        let (signature, doc) = hover_doc(
            "```xml\n<class 'Greeter'>\n```\n---\nGreets people.",
            LspLanguage::Python,
        );
        assert_eq!(signature.as_deref(), Some("class Greeter"));
        assert!(doc_html(&doc).contains("Greets people."));

        let (signature, _) = hover_doc(
            "```xml\n<special-form 'typing.Optional'>\n```\n---\nOptional[X] is equivalent to X | None.",
            LspLanguage::Python,
        );
        assert_eq!(signature.as_deref(), Some("special-form typing.Optional"));

        let (signature, doc) = hover_doc(
            "```xml\n<types.UnionType special-form 'int | None'>\n```",
            LspLanguage::Python,
        );
        assert_eq!(signature.as_deref(), Some("special-form int | None"));
        assert!(doc.is_none());
    }

    #[test]
    fn an_xml_fence_that_is_not_a_kind_and_name_stays_an_ordinary_fence_for_python() {
        let (signature, doc) = hover_doc("```xml\n<div>hi</div>\n```", LspLanguage::Python);
        assert_eq!(signature, None);
        let rendered = doc.expect("doc");
        assert!(rendered.segments.iter().any(|s| matches!(
            s,
            Segment::Code { lang: Some(lang), text, .. } if lang == "xml" && text.contains("<div>")
        )));
    }

    #[test]
    fn a_multi_line_xml_fence_is_left_alone_for_python() {
        let (signature, doc) = hover_doc("```xml\n<a 'b'>\n<c 'd'>\n```", LspLanguage::Python);
        assert_eq!(signature, None);
        assert!(doc.is_some());
    }

    #[test]
    fn the_xml_fence_rewrite_is_python_only() {
        let (signature, _) = hover_doc("```xml\n<module 'json'>\n```", LspLanguage::Go);
        assert_eq!(signature, None);
    }

    // -- C++ (Issue #334, docs/design.md §8 "C++" → "hover の応答") -------------

    /// Real clangd 21 (Apple) hover over a function declared in a header.
    const CPP_FUNCTION_HOVER_21: &str = "### function `clamp`  \n\n---\n\u{2192} `int`  \nParameters:  \n- `int v`\n- `int lo`\n- `int hi`\n\nClamps a value into [lo, hi].  \n\n---\n```cpp\n// In namespace geo\nint clamp(int v, int lo, int hi)\n```";

    /// The same hover from LLVM's clangd 23 (blank lines instead of the
    /// two-space line breaks).
    const CPP_FUNCTION_HOVER_23: &str = "### function `clamp`\n\n---\n\u{2192} `int`\n\nParameters:\n\n- `int v`\n- `int lo`\n- `int hi`\n\nClamps a value into [lo, hi].\n\n---\n```cpp\n// In namespace geo\nint clamp(int v, int lo, int hi)\n```";

    #[test]
    fn a_cpp_hover_promotes_the_last_fence_without_its_context_line() {
        for contents in [CPP_FUNCTION_HOVER_21, CPP_FUNCTION_HOVER_23] {
            let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
            assert_eq!(
                signature.as_deref(),
                Some("int clamp(int v, int lo, int hi)")
            );
            let html = doc_html(&doc);
            assert!(!html.contains("### "), "{html}");
            assert!(!html.contains("<h3"), "{html}");
            assert!(!html.contains("function"), "{html}");
            assert!(!html.contains("<hr"), "{html}");
            assert!(html.contains("Parameters:"), "{html}");
            assert!(html.contains(">int v</code>"), "{html}");
            assert!(html.contains('\u{2192}'), "{html}");
            assert!(html.contains("Clamps a value into [lo, hi]."), "{html}");
        }
    }

    #[test]
    fn a_cpp_hover_drops_the_provided_by_line_and_the_access_specifier() {
        let contents = "### instance-method `scaled`  \nprovided by `\"geo/shape.h\"`  \n\n---\n\u{2192} `double`  \nParameters:  \n- `double k`\n\nReturns a scaled copy.  \n\n---\n```cpp\n// In Shape\npublic: double scaled(double k) const\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
        assert_eq!(signature.as_deref(), Some("double scaled(double k) const"));
        let html = doc_html(&doc);
        assert!(!html.contains("provided by"), "{html}");
        assert!(!html.contains("shape.h"), "{html}");
        assert!(html.contains("Returns a scaled copy."), "{html}");
    }

    #[test]
    fn a_cpp_hover_keeps_type_and_size_lines_and_handles_a_lone_specifier_line() {
        let contents = "### field `id_`\n\n---\nType: `int`\n\nOffset: 8 bytes\n\n---\n```cpp\n// In Shape\nprotected:\nint id_ = 0\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
        assert_eq!(signature.as_deref(), Some("int id_ = 0"));
        let html = doc_html(&doc);
        assert!(html.contains("Type:"), "{html}");
        assert!(html.contains("Offset: 8 bytes"), "{html}");
    }

    #[test]
    fn a_cpp_hover_takes_the_last_fence_whatever_its_tag() {
        // A header clangd read as Objective-C++ (no matching translation unit).
        let contents =
            "### function `f`\n\n---\n```objective-cpp\n// In namespace a\nvoid f()\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
        assert_eq!(signature.as_deref(), Some("void f()"));
        assert!(doc.is_none());
        let contents = "### function `main`\n\n---\n\u{2192} `int`\n\n---\n```c\nint main()\n```";
        let (signature, _doc) = hover_doc(contents, LspLanguage::Cpp);
        assert_eq!(signature.as_deref(), Some("int main()"));
    }

    #[test]
    fn a_cpp_doc_comment_code_fence_stays_in_the_doc() {
        let contents = "### function `f`\n\n---\nUse it like:\n\n```cpp\nf();\n```\n\n---\n```cpp\nvoid f()\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
        assert_eq!(signature.as_deref(), Some("void f()"));
        let doc = doc.expect("the example stays");
        assert!(
            doc.segments
                .iter()
                .any(|s| matches!(s, Segment::Code { text, .. } if text == "f();")),
            "{doc:?}"
        );
    }

    // -- C through the same entry (Issue #336): raw shapes from
    // `crates/lsp/tests/clangd.rs`'s C fixture ------------------------------

    #[test]
    fn a_c_struct_hover_keeps_its_doc_and_promotes_the_empty_body_signature() {
        let contents = "### struct `point`  \nprovided by `\"util/math.h\"`  \n\n---\nA point.  \n\n---\n```cpp\nstruct point {}\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
        assert_eq!(signature.as_deref(), Some("struct point {}"));
        let html = doc_html(&doc);
        assert!(html.contains("A point."), "{html}");
        assert!(!html.contains("provided by"), "{html}");
        assert!(!html.contains("<h3"), "{html}");
    }

    #[test]
    fn a_c_macro_hover_promotes_the_define_and_its_expansion() {
        let contents = "### macro `DOUBLE`  \nprovided by `\"util/math.h\"`  \n\n---\n```cpp\n#define DOUBLE(x) ((x) + (x))\n\n// Expands to\n((p.tally.n) + (p.tally.n))\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
        let signature = signature.expect("a signature");
        assert!(signature.starts_with("#define DOUBLE(x)"), "{signature}");
        assert!(signature.contains("// Expands to"), "{signature}");
        assert!(!doc_html(&doc).contains("provided by"));
    }

    #[test]
    fn a_c_struct_member_hover_drops_the_context_line_and_the_public_specifier() {
        let contents = "### field `tally`  \nprovided by `\"util/math.h\"`  \n\n---\nType: `struct tally`  \n\n---\n```cpp\n// In struct point\npublic: struct tally tally\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Cpp);
        assert_eq!(signature.as_deref(), Some("struct tally tally"));
        let html = doc_html(&doc);
        assert!(html.contains("Type:"), "{html}");
        assert!(!html.contains("provided by"), "{html}");
    }

    #[test]
    fn a_cpp_hover_with_no_fence_keeps_its_prose_and_a_heading_only_in_the_first_block() {
        let (signature, doc) = hover_doc("### macro `FOO`\n\n---\nno fence here", LspLanguage::Cpp);
        assert!(signature.is_none());
        let html = doc_html(&doc);
        assert!(html.contains("no fence here"), "{html}");
        assert!(!html.contains("macro"), "{html}");
        // Prose that is not a heading is untouched.
        let (_signature, doc) = hover_doc("plain prose", LspLanguage::Cpp);
        assert!(doc_html(&doc).contains("plain prose"));
    }

    #[test]
    fn the_cpp_signature_cleanup_only_touches_a_leading_context_line_and_specifiers() {
        assert_eq!(
            clean_cpp_signature("// In Foo\ntemplate <typename T>\npublic: void f(T t)"),
            "template <typename T>\nvoid f(T t)"
        );
        assert_eq!(clean_cpp_signature("// In ns\nclass A {}"), "class A {}");
        assert_eq!(
            clean_cpp_signature("int publicity = 0"),
            "int publicity = 0",
            "a name that merely starts with a specifier word is left alone"
        );
        assert_eq!(clean_cpp_signature("// In only"), "");
    }

    // -- Swift (Issue #246, docs/design.md §8 "Swift" → "応答の掃除") --------

    #[test]
    fn swift_signature_fence_is_promoted() {
        let contents = "```swift\nfunc totalArea(_ shapes: [any Shape]) -> Double\n```\n\nSums areas of any shapes.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Swift);
        assert_eq!(
            signature.as_deref(),
            Some("func totalArea(_ shapes: [any Shape]) -> Double")
        );
        assert!(doc_html(&doc).contains("Sums areas of any shapes."));
    }

    #[test]
    fn swift_multiple_results_heading_is_dropped_and_the_type_becomes_the_signature() {
        // A real sourcekit-lsp hover over `Point(x: 1, y: 2)`.
        let contents = "## Multiple results\n\n```swift\nstruct Point\n```\n\nA 2D point.\n\n---\n\n```swift\n\ninit(x: Double, y: Double)\n```\n\nCreates a point.";
        let (signature, doc) = hover_doc(contents, LspLanguage::Swift);
        assert_eq!(signature.as_deref(), Some("struct Point"));
        let html = doc_html(&doc);
        assert!(!html.contains("Multiple results"), "{html}");
        assert!(html.contains("A 2D point."), "{html}");
        assert!(html.contains("Creates a point."), "{html}");
        assert!(!html.contains("<hr"), "{html}");
        let has_init_fence = doc.as_ref().is_some_and(|d| {
            d.segments.iter().any(|segment| {
                matches!(segment, Segment::Code { text, .. } if text == "init(x: Double, y: Double)")
            })
        });
        assert!(has_init_fence, "the init fence stays in doc: {doc:?}");
    }

    #[test]
    fn multiple_results_heading_is_left_alone_for_other_languages() {
        let contents = "## Multiple results\n\n```rust\nfn f()\n```";
        let (signature, doc) = hover_doc(contents, LspLanguage::Rust);
        assert_eq!(signature.as_deref(), Some("fn f()"));
        assert!(doc_html(&doc).contains("Multiple results"));
    }

    #[test]
    fn a_multiple_results_heading_later_in_a_swift_hover_is_kept() {
        let contents = "```swift\nfunc f()\n```\n\n## Multiple results";
        let (_signature, doc) = hover_doc(contents, LspLanguage::Swift);
        assert!(doc_html(&doc).contains("Multiple results"));
    }
}
