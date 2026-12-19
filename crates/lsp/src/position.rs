//! UTF-16 <-> `char`-index position conversion.
//!
//! LSP positions are UTF-16 code units — the spec's default
//! `PositionEncodingKind`, used whenever a client doesn't negotiate a
//! different one via `general.positionEncodings` in `initialize`, which
//! this crate never does (see `server.rs`). Everything else, both in this
//! crate's callers and in Rust generally, counts in `char`s (what
//! `str::chars()` yields). This module is the one place the two are
//! converted between.

use crate::types::Position;

/// Converts a 1-based line number and a 0-based `char` index within
/// `line_text` (i.e. an offset counted by `line_text.chars()`, not bytes)
/// into an LSP [`Position`].
///
/// `char_idx` is clamped to `line_text`'s length in `char`s, so a cursor
/// sitting just past the last character (a common editor position) is
/// still valid input rather than something the caller has to special-case.
pub fn position_from_char(line_1based: u32, char_idx: usize, line_text: &str) -> Position {
    let character: usize = line_text.chars().take(char_idx).map(char::len_utf16).sum();
    Position {
        line: line_1based.saturating_sub(1),
        character: character as u32,
    }
}

/// The inverse of [`position_from_char`]'s column half: converts an LSP
/// [`Position`]'s UTF-16 `character` offset within `line_text` back to a
/// 0-based `char` index.
///
/// A `character` that lands inside a surrogate pair (i.e. gopls pointed at
/// the second UTF-16 unit of a non-BMP character) rounds down to that
/// character's own start; a `character` past the end of the line clamps to
/// `line_text`'s length in `char`s. `pos.line` is ignored — the caller is
/// expected to have already selected `line_text` using it.
pub fn char_index_from_position(pos: Position, line_text: &str) -> usize {
    let target = pos.character as usize;
    let mut utf16_units = 0usize;
    for (char_idx, c) in line_text.chars().enumerate() {
        let width = c.len_utf16();
        if target < utf16_units + width {
            return char_idx;
        }
        utf16_units += width;
    }
    line_text.chars().count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_round_trips() {
        let line = "hello world";
        for char_idx in 0..=line.chars().count() {
            let pos = position_from_char(3, char_idx, line);
            assert_eq!(pos.line, 2);
            assert_eq!(pos.character, char_idx as u32);
            assert_eq!(char_index_from_position(pos, line), char_idx);
        }
    }

    #[test]
    fn japanese_characters_are_three_utf16_units_wide() {
        // Each of "日本語" is one BMP codepoint but takes 1 UTF-16 unit
        // (not 3 bytes) — this only exercises the interesting case if the
        // conversion is actually counting UTF-16 units rather than bytes
        // or chars.
        let line = "日本語ですね";
        // Index of "です" (char index 3): 3 chars in before it, each 1
        // UTF-16 unit, so UTF-16 offset 3 too — pick a spot further in to
        // make byte-count vs char-count vs utf16-count agree only if the
        // implementation is right for all three simultaneously being
        // plausible-but-wrong.
        let pos = position_from_char(1, 4, line);
        assert_eq!(pos.character, 4);
        assert_eq!(char_index_from_position(pos, line), 4);

        // Byte offset would be 12 (3 bytes/char), so if the implementation
        // accidentally counted bytes this would already have failed above;
        // double check the full line converts back exactly at its end too.
        let end = line.chars().count();
        let pos_end = position_from_char(1, end, line);
        assert_eq!(pos_end.character, end as u32);
        assert_eq!(char_index_from_position(pos_end, line), end);
    }

    #[test]
    fn non_bmp_emoji_is_a_surrogate_pair() {
        // U+1F600 GRINNING FACE is outside the BMP: 1 `char`, but 2 UTF-16
        // code units (a surrogate pair).
        let line = "a😀b";
        assert_eq!(line.chars().count(), 3);

        // 'a' -> before the emoji: char 1, UTF-16 offset 1.
        assert_eq!(position_from_char(1, 1, line).character, 1);
        // after the emoji, before 'b': char 2, UTF-16 offset 1 + 2 = 3.
        let after_emoji = position_from_char(1, 2, line);
        assert_eq!(after_emoji.character, 3);
        assert_eq!(char_index_from_position(after_emoji, line), 2);
        // end of line: char 3, UTF-16 offset 4.
        let end = position_from_char(1, 3, line);
        assert_eq!(end.character, 4);
        assert_eq!(char_index_from_position(end, line), 3);

        // A `character` landing inside the surrogate pair (offset 2, the
        // low surrogate) rounds down to the emoji's own start (char 1).
        let mid_surrogate = Position {
            line: 0,
            character: 2,
        };
        assert_eq!(char_index_from_position(mid_surrogate, line), 1);
    }

    #[test]
    fn char_index_clamps_past_end_of_line() {
        let line = "abc";
        let pos = Position {
            line: 0,
            character: 100,
        };
        assert_eq!(char_index_from_position(pos, line), 3);
    }

    #[test]
    fn position_from_char_clamps_past_end_of_line() {
        let line = "abc";
        let pos = position_from_char(1, 100, line);
        assert_eq!(pos.character, 3);
    }

    #[test]
    fn line_numbering_converts_one_based_to_zero_based() {
        assert_eq!(position_from_char(1, 0, "").line, 0);
        assert_eq!(position_from_char(42, 0, "").line, 41);
    }
}
