//! How alike two lines are, for choosing which removed line to pair with
//! which added line (docs/design.md §2 "行内差分", Issue #228 stage p2).
//!
//! A port of `web/src/lib/inlineDiff.ts`'s `inlineSimilarity` — same tokens,
//! same weighted LCS, same range limits — pinned to it by the shared cases in
//! `web/src/lib/fixtures/inlineSimilarityCases.json` (both sides read that
//! file). Only the similarity is ported: the changed ranges are computed by
//! the web when it paints a pair.
//!
//! A separate module rather than part of `diff.rs`: it is a pure function of
//! two strings with its own Unicode tables and tests, and `diff.rs` is already
//! the row builder plus its (long) tests.

use std::sync::OnceLock;

use regex::Regex;

/// A line of this many UTF-16 code units or more, on either side, is never
/// compared (`INLINE_MAX_LINE_LENGTH` in `inlineDiff.ts`).
const MAX_LINE_LENGTH: usize = 1024;

/// The LCS table's size limit (`INLINE_MAX_LCS_CELLS` in `inlineDiff.ts`).
const MAX_LCS_CELLS: usize = 250_000;

/// Characters kept by the LCS over the characters of the longer side, both in
/// UTF-16 code units and without whitespace tokens or leading whitespace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Similarity {
    pub kept: u32,
    pub longer: u32,
}

impl Similarity {
    /// `kept / longer >= 0.5`, in integers (0.5 is exact). Two lines with
    /// nothing but whitespace (`longer == 0`) are the same, so similar.
    pub(crate) fn is_similar(self) -> bool {
        self.kept * 2 >= self.longer
    }

    /// `kept / longer` scaled to 0..=1_000_000 and floored (1_000_000 when
    /// `longer` is 0): an integer score, so summing and comparing scores is
    /// exact and identical on every platform.
    pub(crate) fn score(self) -> u64 {
        if self.longer == 0 {
            1_000_000
        } else {
            u64::from(self.kept) * 1_000_000 / u64::from(self.longer)
        }
    }
}

/// The integer score ([`Similarity::score`]) of a pair that is similar
/// (0.5 or more), else `None` (also for an out-of-range pair).
///
/// Skips the LCS when the shorter side's non-space characters are under half
/// of the longer side's: the LCS keeps at most the shorter side's characters
/// (`kept <= short`), so `kept * 2 <= short * 2 < longer` and the pair cannot
/// reach 0.5. This gives the same answer as the full comparison, whichever of
/// it and the range limits (which also say "not similar") comes first.
pub(crate) fn similar_score(left: &str, right: &str) -> Option<u64> {
    let (a, b) = (non_space_units(left), non_space_units(right));
    if a.min(b) * 2 < a.max(b) {
        return None;
    }
    compare(left, right)
        .filter(|s| s.is_similar())
        .map(Similarity::score)
}

/// UTF-16 length of `s` without spaces and tabs (the leading run included):
/// the `longer` side of [`Similarity`] is the larger of these.
fn non_space_units(s: &str) -> u32 {
    s.chars()
        .filter(|&c| !is_space(c))
        .map(|c| c.len_utf16() as u32)
        .sum()
}

struct Token<'a> {
    text: &'a str,
    /// UTF-16 length of `text`.
    units: u32,
    space: bool,
}

// The same classes as `inlineDiff.ts`: letters, digits, combining marks and
// `_` make a word; Han / Hiragana / Katakana (script extensions, so 々 and ー
// count) are one token per character, marks after them included.
fn word_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[\p{L}\p{N}\p{M}_]$").expect("valid regex"))
}

fn mark_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\p{M}$").expect("valid regex"))
}

fn cjk_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]$")
            .expect("valid regex")
    })
}

fn matches_class(re: &Regex, ch: char) -> bool {
    let mut buf = [0u8; 4];
    re.is_match(ch.encode_utf8(&mut buf))
}

fn is_word(ch: char) -> bool {
    if ch.is_ascii() {
        ch.is_ascii_alphanumeric() || ch == '_'
    } else {
        matches_class(word_regex(), ch)
    }
}

fn is_mark(ch: char) -> bool {
    !ch.is_ascii() && matches_class(mark_regex(), ch)
}

fn is_cjk(ch: char) -> bool {
    !ch.is_ascii() && matches_class(cjk_regex(), ch) && !is_mark(ch)
}

fn is_space(ch: char) -> bool {
    ch == ' ' || ch == '\t'
}

/// Splits `text` into tokens: a run of letters/digits/marks/`_` is one word
/// (each CJK character its own, with any marks after it), a run of
/// spaces/tabs is one token, any other character is its own token.
fn tokenize(text: &str) -> Vec<Token<'_>> {
    let mut out = Vec::new();
    let mut chars = text.char_indices().peekable();
    while let Some((start, ch)) = chars.next() {
        let mut end = start + ch.len_utf8();
        let mut space = false;
        if is_space(ch) {
            space = true;
            while let Some(&(i, next)) = chars.peek() {
                if !is_space(next) {
                    break;
                }
                end = i + next.len_utf8();
                chars.next();
            }
        } else if is_word(ch) {
            let cjk = is_cjk(ch);
            while let Some(&(i, next)) = chars.peek() {
                if !is_word(next) || (!is_mark(next) && (cjk || is_cjk(next))) {
                    break;
                }
                end = i + next.len_utf8();
                chars.next();
            }
        }
        let slice = &text[start..end];
        out.push(Token {
            text: slice,
            units: slice.encode_utf16().count() as u32,
            space,
        });
    }
    out
}

/// A matched token's weight in the LCS: a non-space token is worth its
/// character count times 1024 plus 1, a space token 1 (docs/design.md §2
/// "LCS の重み").
fn weight(t: &Token) -> u32 {
    if t.space { 1 } else { t.units * 1024 + 1 }
}

/// The lengths of the common head and tail (by text) of two token lists; the
/// tail is taken from what the head left.
fn head_tail(a: &[Token], b: &[Token]) -> (usize, usize) {
    let mut head = 0;
    while head < a.len() && head < b.len() && a[head].text == b[head].text {
        head += 1;
    }
    let mut tail = 0;
    while a.len() - tail > head
        && b.len() - tail > head
        && a[a.len() - 1 - tail].text == b[b.len() - 1 - tail].text
    {
        tail += 1;
    }
    (head, tail)
}

/// Characters of the non-space tokens of `a` that a maximum-weight common
/// subsequence with `b` keeps. Common head/tail are matched up front.
fn lcs_kept(a: &[Token], b: &[Token], head: usize, tail: usize) -> u32 {
    let chars = |t: &Token| if t.space { 0 } else { t.units };
    let mut kept: u32 = a[..head].iter().map(chars).sum();
    kept += a[a.len() - tail..].iter().map(chars).sum::<u32>();
    let mid_a = &a[head..a.len() - tail];
    let mid_b = &b[head..b.len() - tail];
    let (n, m) = (mid_a.len(), mid_b.len());
    if n == 0 || m == 0 {
        return kept;
    }
    // dp[i][j] = best weight for mid_a[i..] and mid_b[j..].
    let w = m + 1;
    let mut dp = vec![0u32; (n + 1) * w];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * w + j] = if mid_a[i].text == mid_b[j].text {
                dp[(i + 1) * w + j + 1] + weight(&mid_a[i])
            } else {
                dp[(i + 1) * w + j].max(dp[i * w + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if mid_a[i].text == mid_b[j].text
            && dp[i * w + j] == dp[(i + 1) * w + j + 1] + weight(&mid_a[i])
        {
            kept += chars(&mid_a[i]);
            i += 1;
            j += 1;
        } else if dp[(i + 1) * w + j] >= dp[i * w + j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    kept
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn leading_whitespace_len(s: &str) -> usize {
    s.len() - s.trim_start_matches([' ', '\t']).len()
}

/// `None` when the pair is out of range (a side of 1024 UTF-16 units or more,
/// or an LCS of more than 250,000 cells).
fn compare(left: &str, right: &str) -> Option<Similarity> {
    if utf16_len(left) >= MAX_LINE_LENGTH || utf16_len(right) >= MAX_LINE_LENGTH {
        return None;
    }
    let lt = tokenize(&left[leading_whitespace_len(left)..]);
    let rt = tokenize(&right[leading_whitespace_len(right)..]);
    let (head, tail) = head_tail(&lt, &rt);
    if (lt.len() - head - tail) * (rt.len() - head - tail) > MAX_LCS_CELLS {
        return None;
    }
    let kept = lcs_kept(&lt, &rt, head, tail);
    let non_space = |ts: &[Token]| ts.iter().filter(|t| !t.space).map(|t| t.units).sum::<u32>();
    Some(Similarity {
        kept,
        longer: non_space(&lt).max(non_space(&rt)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    /// A case text: a plain string, or a list of strings and
    /// `{ "repeat": s, "times": n }` parts joined together.
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Text {
        Plain(String),
        Parts(Vec<Part>),
    }

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Part {
        Str(String),
        Repeat { repeat: String, times: usize },
    }

    impl Text {
        fn expand(&self) -> String {
            match self {
                Text::Plain(s) => s.clone(),
                Text::Parts(parts) => parts
                    .iter()
                    .map(|p| match p {
                        Part::Str(s) => s.clone(),
                        Part::Repeat { repeat, times } => repeat.repeat(*times),
                    })
                    .collect(),
            }
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        name: String,
        left: Text,
        right: Text,
        #[serde(default)]
        out_of_range: bool,
        #[serde(default)]
        kept: u32,
        #[serde(default)]
        longer: u32,
    }

    #[test]
    fn matches_the_shared_cases_with_the_web() {
        let cases: Vec<Case> = serde_json::from_str(include_str!(
            "../../../web/src/lib/fixtures/inlineSimilarityCases.json"
        ))
        .expect("fixture parses");
        assert!(cases.len() >= 30);
        for c in &cases {
            let (l, r) = (c.left.expand(), c.right.expand());
            let expected = if c.out_of_range {
                None
            } else {
                Some(Similarity {
                    kept: c.kept,
                    longer: c.longer,
                })
            };
            assert_eq!(compare(&l, &r), expected, "{}", c.name);
            assert_eq!(
                similar_score(&l, &r).is_some(),
                expected.is_some_and(Similarity::is_similar),
                "{} (prefilter)",
                c.name
            );
            assert_eq!(compare(&r, &l), expected, "{} (swapped)", c.name);
        }
    }

    #[test]
    fn similar_at_exactly_half_and_not_below() {
        assert!(similar_score("xx.yy!", "xx.zz?").is_some());
        assert!(similar_score("xx.yyy!", "xx.zzz?").is_none());
        assert!(similar_score("", "  ").is_some());
        assert!(similar_score(&"a".repeat(1024), &"a".repeat(1024)).is_none());
    }

    #[test]
    fn score_is_exact_integer_arithmetic() {
        assert_eq!(similar_score("abc", "abc"), Some(1_000_000));
        assert_eq!(similar_score("", ""), Some(1_000_000));
        assert_eq!(similar_score("xx.yy!", "xx.zz?"), Some(500_000));
        assert_eq!(similar_score("alpha", "omega"), None);
    }

    /// The length prefilter of [`similar_score`] never changes the answer:
    /// compared with the full comparison over many generated pairs (short
    /// alphabet so pairs land on both sides of 0.5), including the case files.
    #[test]
    fn the_length_prefilter_gives_the_full_comparisons_answer() {
        let full = |l: &str, r: &str| {
            compare(l, r)
                .filter(|s| s.is_similar())
                .map(Similarity::score)
        };
        let alphabet = [
            "a", "b", "ab", "_", ".", " ", "\t", "日", "😀", "é", "\u{301}", "１",
        ];
        let mut seed: u64 = 42;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) as usize
        };
        let mut texts = vec![String::new(), " ".to_string()];
        for _ in 0..80 {
            let len = next() % 9;
            texts.push(
                (0..len)
                    .map(|_| alphabet[next() % alphabet.len()])
                    .collect(),
            );
        }
        // Out of range on one side, the other way round for the LCS cap.
        texts.push("a".repeat(1023));
        texts.push("a ".repeat(600));
        for l in &texts {
            for r in &texts {
                assert_eq!(similar_score(l, r), full(l, r), "{l:?} vs {r:?}");
            }
        }
    }
}
