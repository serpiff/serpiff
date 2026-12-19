// Pure helpers for the intra-line ("inline") highlight of a `modified` diff
// row (docs/design.md §2 "行内差分", Issue #228): which ranges of the left
// and right line changed, and whether the two lines are similar enough for
// that to be worth showing at all. Framework-free, like `hunks.ts`/
// `indentSpan.ts` — `SplitDiff.tsx`'s `TokenizedText` paints the ranges and
// `PeekPanel.tsx` reuses it. Ranges are UTF-16 `[start, end)` offsets into
// the line text, the same unit Shiki tokens and search matches use. The
// rules here are mirrored on the server by stage p2 (`flush_pending`), so
// `inlineSimilarity` is exported and pinned by tests.

import { indentDiff, leadingWhitespace } from './indentSpan';

/** Below this `inlineSimilarity` the pair is treated as rewritten (or just
 * neighbouring, unrelated lines) and painted whole-row red/green as before. */
export const INLINE_SIMILARITY_THRESHOLD = 0.5;

/** A line of this many UTF-16 code units or more, on either side, is never
 * compared (the same cap GitHub Desktop uses). */
export const INLINE_MAX_LINE_LENGTH = 1024;

/** The DP of the token LCS needs `n * m` cells (the tokens left after the
 * common head/tail are matched off, leading whitespace excluded); a pair
 * whose product exceeds this is not compared (painted whole-row). */
export const INLINE_MAX_LCS_CELLS = 250_000;

/** A changed range of one line: UTF-16 offsets, `start` inclusive, `end`
 * exclusive. */
export interface InlineRange {
  start: number;
  end: number;
}

/** The changed ranges of a compared pair (each side sorted, non-overlapping). */
export interface InlineDiff {
  left: InlineRange[];
  right: InlineRange[];
}

interface Token {
  text: string;
  /** What the LCS compares: `text`, except a prose whitespace token's is one
   * fixed string (any whitespace run matches any other). */
  key: string;
  start: number;
  end: number;
  space: boolean;
}

// Letters, digits, `_` and combining marks (`\p{M}`: NFD accents, vowel
// signs). A mark right after a word or CJK character stays in its token; a
// mark with nothing to attach to starts a word of its own.
const WORD_CHAR = /^[\p{L}\p{N}\p{M}_]$/u;
const MARK_CHAR = /^\p{M}$/u;
// Han / Hiragana / Katakana (script extensions, so 々 and ー count too):
// one token per character, else a Japanese sentence would be a single word.
const CJK_CHAR = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}]$/u;

function isCjk(ch: string): boolean {
  return CJK_CHAR.test(ch) && !MARK_CHAR.test(ch);
}

function isRawSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

/** Prose (rendered Markdown text): also line breaks, which a reflow moves. */
function isProseSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/** Splits `text` (from `from`) into tokens: a run of letters/digits/marks/`_`
 * is one word (each CJK character its own, with any marks after it), a run of
 * spaces/tabs is one token, any other character (a surrogate pair counts as
 * one) is its own token. */
function tokenize(text: string, from: number, prose = false): Token[] {
  const isSpace = prose ? isProseSpace : isRawSpace;
  const out: Token[] = [];
  let i = from;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    let end = i + ch.length;
    let space = false;
    if (isSpace(ch)) {
      space = true;
      while (end < text.length && isSpace(text[end]!)) end++;
    } else if (WORD_CHAR.test(ch)) {
      const cjk = isCjk(ch);
      while (end < text.length) {
        const next = String.fromCodePoint(text.codePointAt(end)!);
        if (!WORD_CHAR.test(next) || (!MARK_CHAR.test(next) && (cjk || isCjk(next)))) break;
        end += next.length;
      }
    }
    const slice = text.slice(i, end);
    out.push({ text: slice, key: prose && space ? ' ' : slice, start: i, end, space });
    i = end;
  }
  return out;
}

/** The raw path's LCS weight factor (`INLINE_MAX_LINE_LENGTH`); the prose
 * path's is `PROSE_MAX_LENGTH`. */
const RAW_WEIGHT_FACTOR = 1024;

/** Weight of a matched token in the LCS: a non-space token is worth its
 * character count times `factor` (1024 for raw lines) plus 1, a space token 1. Every line is under
 * 1024 units, so the extra 1s never outweigh one character: the LCS keeps the
 * most characters first (which makes the similarity the same from either
 * side), then the most matched tokens, whitespace included (which joins the
 * changed ranges). */
function weight(t: Token, factor: number): number {
  return t.space ? 1 : t.text.length * factor + 1;
}

/** Number of DP cells {@link lcsMatched} would fill for `a` and `b` (after
 * its common head/tail are matched off). */
function lcsCells(a: Token[], b: Token[]): number {
  let head = 0;
  while (head < a.length && head < b.length && a[head].key === b[head].key) head++;
  let ta = a.length;
  let tb = b.length;
  while (ta > head && tb > head && a[ta - 1].key === b[tb - 1].key) {
    ta--;
    tb--;
  }
  return (ta - head) * (tb - head);
}

/** Maximum-weight common subsequence of two token lists by text ({@link weight}):
 * returns which tokens on each side are matched. Common head/tail are matched
 * up front (optimal for positive weights), only the middle runs the
 * quadratic DP. */
function lcsMatched(a: Token[], b: Token[], factor: number): { a: boolean[]; b: boolean[] } {
  const ma = new Array<boolean>(a.length).fill(false);
  const mb = new Array<boolean>(b.length).fill(false);
  let head = 0;
  while (head < a.length && head < b.length && a[head].key === b[head].key) {
    ma[head] = mb[head] = true;
    head++;
  }
  let ta = a.length;
  let tb = b.length;
  while (ta > head && tb > head && a[ta - 1].key === b[tb - 1].key) {
    ta--;
    tb--;
    ma[ta] = mb[tb] = true;
  }
  const n = ta - head;
  const m = tb - head;
  if (n === 0 || m === 0) return { a: ma, b: mb };
  // dp[i][j] = best weight for a[head+i..ta) and b[head+j..tb).
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[head + i].key === b[head + j].key
          ? dp[(i + 1) * w + j + 1] + weight(a[head + i], factor)
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[head + i].key === b[head + j].key && dp[i * w + j] === dp[(i + 1) * w + j + 1] + weight(a[head + i], factor)) {
      ma[head + i] = mb[head + j] = true;
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return { a: ma, b: mb };
}

/** The unmatched runs of `tokens` as ranges (consecutive unmatched tokens
 * become one range). */
function unmatchedRanges(tokens: Token[], matched: boolean[]): InlineRange[] {
  const out: InlineRange[] = [];
  let cur: InlineRange | null = null;
  tokens.forEach((t, i) => {
    if (matched[i]) {
      cur = null;
    } else if (cur) {
      cur.end = t.end;
    } else {
      cur = { start: t.start, end: t.end };
      out.push(cur);
    }
  });
  return out;
}

/** Joins ranges whose gap in `text` is only spaces/tabs (or nothing), so a
 * changed phrase separated by a space reads as one block. `ranges` is sorted. */
function mergeAcrossWhitespace(text: string, ranges: InlineRange[], gap: RegExp = /^[ \t]*$/): InlineRange[] {
  const out: InlineRange[] = [];
  for (const r of ranges) {
    const prev = out[out.length - 1];
    if (prev && gap.test(text.slice(prev.end, r.start))) prev.end = Math.max(prev.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

function nonSpaceChars(tokens: Token[]): number {
  return tokens.reduce((sum, t) => sum + (t.space ? 0 : t.text.length), 0);
}

interface Comparison {
  /** Characters kept by the LCS / characters of the longer side (see
   * {@link inlineSimilarity}). */
  kept: number;
  longer: number;
  left: InlineRange[];
  right: InlineRange[];
}

/** `null` when the pair is out of range (a side of `INLINE_MAX_LINE_LENGTH`
 * or more, or an LCS of more than `INLINE_MAX_LCS_CELLS` cells): treated as
 * not similar. */
function compare(left: string, right: string): Comparison | null {
  if (left.length >= INLINE_MAX_LINE_LENGTH || right.length >= INLINE_MAX_LINE_LENGTH) return null;
  const leftIndent = leadingWhitespace(left).length;
  const rightIndent = leadingWhitespace(right).length;
  const lt = tokenize(left, leftIndent);
  const rt = tokenize(right, rightIndent);
  if (lcsCells(lt, rt) > INLINE_MAX_LCS_CELLS) return null;
  const matched = lcsMatched(lt, rt, RAW_WEIGHT_FACTOR);
  const kept = lt.reduce((sum, t, i) => sum + (matched.a[i] && !t.space ? t.text.length : 0), 0);
  const longer = Math.max(nonSpaceChars(lt), nonSpaceChars(rt));

  // Issue #162's "共通の先頭を除いた残り" (docs/design.md §2 "インデントだけの
  // 変更") for the indentation, then the body ranges.
  const indent = indentDiff(left, right);
  const leftRanges: InlineRange[] = [];
  const rightRanges: InlineRange[] = [];
  if (indent.leftExtra.length > 0) leftRanges.push({ start: indent.commonPrefixLen, end: leftIndent });
  if (indent.rightExtra.length > 0) rightRanges.push({ start: indent.commonPrefixLen, end: rightIndent });
  leftRanges.push(...unmatchedRanges(lt, matched.a));
  rightRanges.push(...unmatchedRanges(rt, matched.b));
  return {
    kept,
    longer,
    left: mergeAcrossWhitespace(left, leftRanges),
    right: mergeAcrossWhitespace(right, rightRanges),
  };
}

/** Kept tokens' characters over the longer side's characters, both without
 * whitespace tokens or leading whitespace (docs/design.md §2 "似ている度合い").
 * `1` when neither side has anything but whitespace, `0` when the pair is out
 * of range (a side of `INLINE_MAX_LINE_LENGTH` or more, or an LCS of more
 * than `INLINE_MAX_LCS_CELLS` cells) — not similar. */
export function inlineSimilarity(left: string, right: string): number {
  const c = compare(left, right);
  if (!c) return 0;
  return c.longer === 0 ? 1 : c.kept / c.longer;
}

/** The changed ranges of `left`/`right` (a `modified` row's two lines), or
 * `null` when the pair is not similar enough
 * (`inlineSimilarity < INLINE_SIMILARITY_THRESHOLD`, which includes an
 * out-of-range pair) and is painted whole-row instead. */
export function inlineDiff(left: string, right: string): InlineDiff | null {
  const c = compare(left, right);
  // `kept / longer >= 0.5` in integers (0.5 is exact in floating point).
  if (!c || c.kept < c.longer * INLINE_SIMILARITY_THRESHOLD) return null;
  return { left: c.left, right: c.right };
}

// ---------------------------------------------------------------------------
// Prose: the text of a rendered Markdown unit (docs/design.md §19 "語単位の
// 差分", #88). The same tokens, LCS and similarity as above, with: a whitespace
// run (space, tab, `\n`, `\r`) is one token that matches any other whitespace
// run (a reflow is invisible once rendered), no leading-indent handling, the
// ranges trimmed of whitespace at both ends (a whitespace-only range is
// dropped), and a larger cap. The raw functions above are unchanged.
// ---------------------------------------------------------------------------

/** A prose text of this many UTF-16 code units or more, on either side, is
 * never compared. The LCS weight factor is the same number, so the `+ 1`s of
 * a text's (fewer than this many) tokens never outweigh one character. */
export const PROSE_MAX_LENGTH = 4096;

const PROSE_GAP = /^[ \t\n\r]*$/;

/** A {@link Comparison} with the tokens and the LCS it came from. */
interface ProseComparison extends Comparison {
  lt: Token[];
  rt: Token[];
  matched: { a: boolean[]; b: boolean[] };
}

/** `null` when out of range (see {@link PROSE_MAX_LENGTH}, `INLINE_MAX_LCS_CELLS`). */
function compareProse(left: string, right: string): ProseComparison | null {
  if (left.length >= PROSE_MAX_LENGTH || right.length >= PROSE_MAX_LENGTH) return null;
  const lt = tokenize(left, 0, true);
  const rt = tokenize(right, 0, true);
  if (lcsCells(lt, rt) > INLINE_MAX_LCS_CELLS) return null;
  const matched = lcsMatched(lt, rt, PROSE_MAX_LENGTH);
  const kept = lt.reduce((sum, t, i) => sum + (matched.a[i] && !t.space ? t.text.length : 0), 0);
  const longer = Math.max(nonSpaceChars(lt), nonSpaceChars(rt));
  return {
    kept,
    longer,
    left: proseRanges(left, unmatchedRanges(lt, matched.a)),
    right: proseRanges(right, unmatchedRanges(rt, matched.b)),
    lt,
    rt,
    matched,
  };
}

/** `c` is similar enough, and both texts have something but whitespace. */
function proseComparable<T extends Comparison>(c: T | null, left: string, right: string): c is T {
  if (!c || c.longer === 0 || c.kept < c.longer * INLINE_SIMILARITY_THRESHOLD) return false;
  // A side with no text of its own has nothing to compare against.
  return /[^ \t\n\r]/.test(left) && /[^ \t\n\r]/.test(right);
}

/** {@link mergeAcrossWhitespace}, then each range trimmed of whitespace at
 * both ends; a range with nothing else is dropped. */
function proseRanges(text: string, ranges: InlineRange[]): InlineRange[] {
  const out: InlineRange[] = [];
  for (const r of mergeAcrossWhitespace(text, ranges, PROSE_GAP)) {
    const slice = text.slice(r.start, r.end);
    const lead = slice.length - slice.replace(/^[ \t\n\r]+/, '').length;
    if (lead === slice.length) continue;
    const trail = slice.length - slice.replace(/[ \t\n\r]+$/, '').length;
    out.push({ start: r.start + lead, end: r.end - trail });
  }
  return out;
}

/** {@link inlineSimilarity} for prose: `0` when out of range, `1` when
 * neither side has anything but whitespace. */
export function proseSimilarity(left: string, right: string): number {
  const c = compareProse(left, right);
  if (!c) return 0;
  return c.longer === 0 ? 1 : c.kept / c.longer;
}

/** Per-character format keys of a prose text (docs/design.md §19 "書式の
 * 違い", #302): one string per UTF-16 code unit, `text.length` of them. Two
 * characters that the LCS pairs differ in format when their keys differ. */
export type FormatKeys = readonly string[];

/** The matched tokens of `tokens` (non-whitespace ones only), in order. The
 * LCS pairs the i-th matched token of one side with the i-th of the other. */
function matchedTokens(tokens: Token[], matched: boolean[]): Token[] {
  return tokens.filter((t, i) => matched[i] && !t.space);
}

/** Ranges of the characters of the LCS-paired tokens whose format keys differ. */
function formatRanges(
  lt: Token[],
  rt: Token[],
  matched: { a: boolean[]; b: boolean[] },
  leftFormat: FormatKeys,
  rightFormat: FormatKeys,
): { left: InlineRange[]; right: InlineRange[] } {
  const ma = matchedTokens(lt, matched.a);
  const mb = matchedTokens(rt, matched.b);
  const left: InlineRange[] = [];
  const right: InlineRange[] = [];
  const push = (out: InlineRange[], at: number) => {
    const last = out[out.length - 1];
    if (last && last.end === at) last.end = at + 1;
    else out.push({ start: at, end: at + 1 });
  };
  ma.forEach((a, i) => {
    const b = mb[i]!;
    for (let j = 0; j < a.text.length; j++) {
      if (leftFormat[a.start + j] !== rightFormat[b.start + j]) {
        push(left, a.start + j);
        push(right, b.start + j);
      }
    }
  });
  return { left, right };
}

function sortedRanges(ranges: InlineRange[]): InlineRange[] {
  return ranges.slice().sort((x, y) => x.start - y.start || x.end - y.end);
}

/**
 * The changed ranges of the texts of a rendered unit's two versions, also
 * marking characters whose format differs (#302):
 * `leftFormat` / `rightFormat` hold one key per UTF-16 code unit of the text
 * (an image is one private-use-plane character, two units with the same key).
 * Similarity is measured on the text only (`proseSimilarity <
 * INLINE_SIMILARITY_THRESHOLD`, out of range included). Where the texts match up to
 * whitespace and no format differs the result is `{ left: [], right: [] }`
 * (not `null`); `null` is for a pair that is not similar, out of range, or
 * has a side with nothing but whitespace.
 */
export function proseDiffFormatted(left: string, right: string, leftFormat: FormatKeys, rightFormat: FormatKeys): InlineDiff | null {
  const c = compareProse(left, right);
  if (!proseComparable(c, left, right)) return null;
  const { lt, rt, matched } = c;
  const f = formatRanges(lt, rt, matched, leftFormat, rightFormat);
  return {
    left: proseRanges(left, sortedRanges([...unmatchedRanges(lt, matched.a), ...f.left])),
    right: proseRanges(right, sortedRanges([...unmatchedRanges(rt, matched.b), ...f.right])),
  };
}
