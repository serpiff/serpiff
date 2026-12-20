// Pure helpers for a `whitespace` diff row's own leading-indentation
// highlight (docs/design.md §2 "インデントだけの変更", Issue #162): which
// part of each side's leading whitespace is shared with the other side
// (rendered plainly, like any other unchanged text) versus which part is
// that side's own "extra" (rendered in a small tinted span) — plus the
// token-splitting needed to carve that span out of an already-tokenized
// (Shiki) line without disturbing the syntax highlighting of the rest of
// it, and the match-clipping needed to keep search `<mark>`s working
// across all three pieces. Framework-free, like `hunks.ts`/`decls.ts` —
// `SplitDiff.tsx`'s `TokenizedText` and `PeekPanel.tsx`'s `PeekLine` both
// call into this for a `whitespace` row.
//
// The faint `·`/`→`/frame glyphs (docs/design.md §2 "空白の記号", Issue #201)
// are drawn as CSS overlays (`SplitDiff.module.css`'s `.wsSpaces`/`.wsTab`/
// `.wsIdeo`) on top of the whitespace's own `<span>`, NOT substituted into
// the DOM text — replacing the actual character would change a tab's own
// rendered width (breaking indentation alignment), and would replace what
// a browser's own text search/copy or this app's own search match sees with
// a glyph that was never really there. `whitespaceGlyphRuns` /
// `glyphPieces` below only decide WHICH whitespace gets a glyph and how it
// is cut into spans; the DOM always keeps rendering the real characters.

import type { ShikiLine, ShikiToken } from './diffText';

const LEADING_WS = /^[ \t]*/;

/** `text`'s leading run of spaces/tabs only (never anything past the first
 * non-space/tab character). */
export function leadingWhitespace(text: string): string {
  return LEADING_WS.exec(text)?.[0] ?? '';
}

/** The split of a `whitespace` row's two leading-whitespace runs into a
 * shared prefix and each side's own leftover — docs/design.md §2's "共通の
 * 先頭を除いた残り". `commonPrefixLen` is how many LEADING characters the
 * two sides' indentation agree on character-for-character (a mismatched
 * space-vs-tab at the very first character makes it 0, even if the rest of
 * the line then happens to line up); `leftExtra`/`rightExtra` are what's
 * left of each side's own indentation beyond that shared run — empty when
 * that side's indentation is wholly a prefix of the other's (nothing of
 * its own to call out). */
export interface IndentDiff {
  commonPrefixLen: number;
  leftExtra: string;
  rightExtra: string;
}

/** Computes {@link IndentDiff} for a `whitespace` row's two original (not
 * normalized) line texts. */
export function indentDiff(leftText: string, rightText: string): IndentDiff {
  const leftIndent = leadingWhitespace(leftText);
  const rightIndent = leadingWhitespace(rightText);
  const minLen = Math.min(leftIndent.length, rightIndent.length);
  let commonPrefixLen = 0;
  while (commonPrefixLen < minLen && leftIndent[commonPrefixLen] === rightIndent[commonPrefixLen]) {
    commonPrefixLen++;
  }
  return {
    commonPrefixLen,
    leftExtra: leftIndent.slice(commonPrefixLen),
    rightExtra: rightIndent.slice(commonPrefixLen),
  };
}

/** What a glyph span draws: a run of spaces (`·` per column), one tab
 * (`→`), or one ideographic space U+3000 (a thin frame). */
export type GlyphKind = 'spaces' | 'tab' | 'ideo';

/** One span's worth of whitespace to overlay a glyph on: the half-open
 * `[start, end)` UTF-16 range of the text it was computed from. */
export interface GlyphPiece {
  start: number;
  end: number;
  kind: GlyphKind;
}

const WS_RUN = /[ \t\u3000]+/g;

/** The runs of whitespace (space, tab, U+3000 — never NBSP or zero-width)
 * that get glyphs, as `[start, end)` pairs over the WHOLE line `text`
 * (docs/design.md §2 "空白の記号": VS Code's `renderWhitespace: boundary`).
 * A maximal whitespace run is shown unless it is a single space between
 * two non-whitespace characters; so leading and trailing whitespace (and a
 * whitespace-only line, wholly leading), runs of 2+, and any tab or U+3000
 * (even a lone one mid-line) are shown. Boundaries are decided on the whole
 * line, so a caller that renders a line in pieces must compute this once
 * and clip with {@link glyphPieces}. */
export function whitespaceGlyphRuns(text: string): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  // A trailing `\r` (a CRLF file's line) is not part of the line's content.
  const lineEnd = text.endsWith('\r') ? text.length - 1 : text.length;
  for (const m of text.matchAll(WS_RUN)) {
    const start = m.index;
    const end = start + m[0].length;
    if (m[0] === ' ' && start > 0 && end < lineEnd) continue;
    runs.push([start, end]);
  }
  return runs;
}

/** {@link whitespaceGlyphRuns} cut into span-sized {@link GlyphPiece}s: a
 * run of consecutive spaces is one piece, each tab and each U+3000 its own
 * (their width depends on where they sit), so a mixed run splits at every
 * kind change. Pieces are in order and never overlap. */
export function glyphPieces(text: string): GlyphPiece[] {
  const out: GlyphPiece[] = [];
  for (const [start, end] of whitespaceGlyphRuns(text)) {
    let spacesFrom = -1;
    for (let i = start; i < end; i++) {
      if (text[i] === ' ') {
        if (spacesFrom < 0) spacesFrom = i;
        continue;
      }
      if (spacesFrom >= 0) out.push({ start: spacesFrom, end: i, kind: 'spaces' });
      spacesFrom = -1;
      out.push({ start: i, end: i + 1, kind: text[i] === '\t' ? 'tab' : 'ideo' });
    }
    if (spacesFrom >= 0) out.push({ start: spacesFrom, end, kind: 'spaces' });
  }
  return out;
}

/** Clips `pieces` to the half-open window `[rangeStart, rangeEnd)` and
 * re-bases them to the window's own start (the glyph counterpart of
 * {@link clipMatches}); a spaces piece cut by the window stays one piece
 * on each side. `undefined`/no overlap gives `undefined`. */
export function clipGlyphs(pieces: GlyphPiece[] | undefined, rangeStart: number, rangeEnd: number): GlyphPiece[] | undefined {
  if (!pieces) return undefined;
  const out: GlyphPiece[] = [];
  for (const p of pieces) {
    const start = Math.max(p.start, rangeStart);
    const end = Math.min(p.end, rangeEnd);
    if (start < end) out.push({ kind: p.kind, start: start - rangeStart, end: end - rangeStart });
  }
  return out.length > 0 ? out : undefined;
}

/** Splits one line's Shiki tokens at character offset `at` into
 * `[tokens for [0, at), tokens for [at, end)]`, cutting whichever single
 * token straddles the boundary in two (each half keeping the original
 * token's own `color`/`fontStyle`) so the "rest of the line" half can still
 * be rendered with its normal syntax highlighting. `tokens` undefined (no
 * highlighting for this line at all) yields `[undefined, undefined]` — the
 * caller falls back to slicing the plain text instead. `at <= 0` returns
 * `[[], tokens]` (nothing to cut); `at` past the line's own length returns
 * `[tokens, []]`. */
export function splitTokensAt(tokens: ShikiLine | undefined, at: number): [ShikiLine | undefined, ShikiLine | undefined] {
  if (!tokens) return [undefined, undefined];
  if (at <= 0) return [[], tokens];
  const before: ShikiToken[] = [];
  const after: ShikiToken[] = [];
  let offset = 0;
  for (const tok of tokens) {
    const start = offset;
    const end = offset + tok.content.length;
    offset = end;
    if (end <= at) {
      before.push(tok);
    } else if (start >= at) {
      after.push(tok);
    } else {
      before.push({ ...tok, content: tok.content.slice(0, at - start) });
      after.push({ ...tok, content: tok.content.slice(at - start) });
    }
  }
  return [before, after];
}

/** A search match, as `lib/search.ts`'s `LineSearchMatches` shapes one
 * (kept as an inline structural type here rather than importing that type
 * — see this module's own framework-free convention). */
export interface IndentSpanMatch {
  start: number;
  end: number;
  current: boolean;
}

/** Clips `matches` (offsets into some outer text) to the half-open
 * `[rangeStart, rangeEnd)` window and re-bases the result to that
 * window's own start (`0` at `rangeStart`) — review b2: a match that
 * itself straddles a window boundary is split into one piece per window
 * it overlaps (each keeping the ORIGINAL match's own `current` flag), so
 * `TokenizedText` can call this once per zone it renders separately (the
 * shared indent prefix, the highlighted indent "extra" span, and the rest
 * of the line) and still show a `<mark>` for every part of a match that
 * lands in each — instead of dropping a straddling/inside match
 * outright. A match wholly outside the window is dropped; `undefined`/
 * empty input passes through as `undefined`. */
export function clipMatches<M extends IndentSpanMatch>(matches: M[] | undefined, rangeStart: number, rangeEnd: number): M[] | undefined {
  if (!matches || matches.length === 0) return undefined;
  const out: M[] = [];
  for (const m of matches) {
    const start = Math.max(m.start, rangeStart);
    const end = Math.min(m.end, rangeEnd);
    if (start < end) out.push({ ...m, start: start - rangeStart, end: end - rangeStart });
  }
  return out.length > 0 ? out : undefined;
}
