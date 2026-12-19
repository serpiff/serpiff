//! The optional "AI comment" heading put on an accepted suggestion
//! (docs/design.md §24 "AI のコメントの見出し"): `### 🤖 AI-generated comment`
//! or, for Japanese text, `### 🤖 AIによるコメント`, then a blank line and the
//! text. Pure: the server applies it on Accept.

/// The heading for English text.
pub const HEADING_EN: &str = "### 🤖 AI-generated comment";

/// The heading for Japanese text.
pub const HEADING_JA: &str = "### 🤖 AIによるコメント";

/// Whether `text` has Japanese in it: one hiragana (U+3040–309F), katakana
/// (U+30A0–30FF) or CJK unified ideograph (U+4E00–9FFF, extension A
/// U+3400–4DBF) is enough. Code blocks are not skipped.
pub fn is_japanese(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(c,
            '\u{3040}'..='\u{309F}' | '\u{30A0}'..='\u{30FF}' | '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}')
    })
}

/// The heading [`with_heading`] would use for `text`.
pub fn heading_for(text: &str) -> &'static str {
    if is_japanese(text) {
        HEADING_JA
    } else {
        HEADING_EN
    }
}

/// `text` without its leading blank lines: lines of only spaces, tabs and
/// `\r` (each ending in `\n`) are dropped whole, so the first real line keeps
/// its indentation (a body that opens with an indented code block stays one).
/// The TypeScript twin drops the same.
fn without_leading_blank_lines(text: &str) -> &str {
    let mut rest = text;
    loop {
        match rest
            .trim_start_matches([' ', '\t', '\r'])
            .strip_prefix('\n')
        {
            Some(after) => rest = after,
            None => return rest,
        }
    }
}

/// Whether `text`, leading empty lines ignored, starts with one of the two
/// headings as a line of its own: the first line, minus trailing spaces, tabs
/// and `\r`, equals a heading exactly (no indentation, no BOM; NEL and other
/// Unicode spaces do not count as blank).
pub fn has_heading(text: &str) -> bool {
    let first = without_leading_blank_lines(text)
        .split('\n')
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '\t', '\r']);
    first == HEADING_EN || first == HEADING_JA
}

/// `text` with the heading in front (`heading`, a blank line, `text` minus
/// its leading empty lines), the language taken from `text` itself.
/// Unchanged when it already starts with a heading, so a second pass (or an
/// edit that kept the heading) never doubles it.
pub fn with_heading(text: &str) -> String {
    if has_heading(text) {
        return text.to_string();
    }
    format!(
        "{}\n\n{}",
        heading_for(text),
        without_leading_blank_lines(text)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_text_gets_the_english_heading() {
        assert_eq!(
            with_heading("Please rename this."),
            "### 🤖 AI-generated comment\n\nPlease rename this."
        );
    }

    #[test]
    fn text_with_japanese_gets_the_japanese_heading() {
        for text in [
            "名前を変えてください",
            "ひらがな only",
            "カタカナ only",
            "mixed 漢 text",
        ] {
            assert_eq!(
                with_heading(text),
                format!("### 🤖 AIによるコメント\n\n{text}")
            );
        }
        // Extension A ideographs count too.
        assert!(is_japanese("\u{3400}"));
        assert!(!is_japanese("Plain ASCII, emoji 🤖 and Korean 한글"));
    }

    #[test]
    fn the_heading_is_not_doubled_and_leading_blank_lines_are_ignored() {
        let done = "### 🤖 AI-generated comment\n\nbody";
        assert_eq!(with_heading(done), done);
        let ja = "\n\r\n### 🤖 AIによるコメント\n\n本文";
        assert!(has_heading(ja));
        assert_eq!(with_heading(ja), ja);
        assert!(has_heading("### 🤖 AI-generated comment \t\r\nbody"));
        // Blank lines with spaces, tabs or \r in them count as blank too.
        let blank = "  \n\t\r\n### 🤖 AI-generated comment\n\nx";
        assert!(has_heading(blank));
        assert_eq!(with_heading(blank), blank);
        assert_eq!(
            with_heading("  \n\t\n  code"),
            "### 🤖 AI-generated comment\n\n  code"
        );
        // Only a heading of its own line counts.
        assert!(!has_heading("### 🤖 AI-generated comments about x"));
        assert!(!has_heading("body\n### 🤖 AI-generated comment"));
    }

    #[test]
    fn edge_cases_of_indentation_bom_and_nel() {
        // Indentation is kept, so an indented code block stays one.
        assert_eq!(
            with_heading("    code\n"),
            "### 🤖 AI-generated comment\n\n    code\n"
        );
        assert_eq!(
            with_heading("\n\n  padded"),
            "### 🤖 AI-generated comment\n\n  padded"
        );
        // An indented heading is not a heading.
        assert!(!has_heading("  ### 🤖 AI-generated comment"));
        // A BOM or NEL at either end of the first line makes it no heading.
        assert!(!has_heading("\u{feff}### 🤖 AI-generated comment\n\nx"));
        assert!(!has_heading("### 🤖 AI-generated comment\u{85}\n\nx"));
        assert_eq!(
            with_heading("\u{feff}x"),
            "### 🤖 AI-generated comment\n\n\u{feff}x"
        );
        // A NEL line is not an empty line.
        assert_eq!(
            with_heading("\u{85}\nx"),
            "### 🤖 AI-generated comment\n\n\u{85}\nx"
        );
    }

    #[test]
    fn the_language_is_decided_by_the_text_not_by_an_existing_other_heading() {
        // English heading already there, Japanese body: left alone (it is a heading).
        let t = "### 🤖 AI-generated comment\n\n日本語";
        assert_eq!(with_heading(t), t);
    }
}
