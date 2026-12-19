// Pure helpers behind docs/design.md §20 "検索" (rendered
// Markdown highlighting/landing) that don't need a live DOM — the DOM-
// touching half (turning a text offset into an actual `Range`) lives in
// `components/DiffView/renderedDiffDom.ts` instead, same split that
// module's own doc explains for `firstLineRect`/`locateUnitElement`.
// Framework-free, like `lib/search.ts`/`lib/renderedComments.ts` — no
// React, no DOM.

import type { DiffSide } from '../api/types';
import type { LineSearchMatch, LineSearchMatches } from './search';

/**
 * Buckets `matches` (offsets into the WHOLE `text`, as `lib/search.ts`'s
 * `RenderedFileMatch`/`SearchMatch` carry for a `code` block) by which
 * content line of `text` each one falls on — `ShikiCode`'s own `matches`
 * prop is one `LineSearchMatches` PER line (parallel to `text.split('\n')`/
 * its `firstLine`-numbered `data-line` divs), not block-relative offsets,
 * so `RenderedDiff.tsx`'s `CodeBlockPane` converts here before handing them
 * down. A match never crosses a line (`lib/search.ts`'s own `matchesInText`
 * already guarantees that — it's what PRODUCED these offsets in the first
 * place), so each one belongs to exactly one bucket; `matches` need not be
 * pre-sorted.
 */
export function splitCodeMatchesByLine(text: string, matches: LineSearchMatches): LineSearchMatches[] {
  const lines = text.split('\n');
  const buckets: LineSearchMatches[] = lines.map(() => []);
  const sorted = [...matches].sort((a, b) => a.start - b.start);
  let lineStart = 0;
  let mi = 0;
  for (let li = 0; li < lines.length && mi < sorted.length; li++) {
    const lineEnd = lineStart + lines[li]!.length;
    while (mi < sorted.length && sorted[mi]!.start < lineEnd) {
      const m = sorted[mi]!;
      buckets[li]!.push({ start: m.start - lineStart, end: m.end - lineStart, current: m.current });
      mi++;
    }
    lineStart = lineEnd + 1; // The '\n' `split` consumed.
  }
  return buckets;
}

/** The 0-based index, within `text.split('\n')`, of the line containing
 * character `offset` — `RenderedDiff.tsx`'s own row-anchor landing uses
 * this to turn a code match's block-relative `start` into the actual file
 * line number (`block.first_line + matchLineIndex(...)`) `ShikiCode`'s own
 * `data-line` divs are keyed by. */
export function matchLineIndex(text: string, offset: number): number {
  let line = 0;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/**
 * Which pane (base/head) a rendered match's own landing should align
 * against — `lib/search.ts`'s `RenderedFileMatch.side` is `'base'` /
 * `'head'` / `'both'` (a `'both'` match highlights BOTH panes, see
 * `RenderedDiff.tsx`'s own per-side match filtering, but a landing can only
 * scroll to ONE of them). Prefers `'right'` (head) when both panes exist,
 * same "head wins a tie" convention `RenderedDiff.tsx` already uses
 * elsewhere (`chevronSide`, `measure`'s own `statusSide`) — falls back to
 * `'left'` only when there's no head block to land on at all (a removed-
 * only row).
 */
export function renderedMatchLandingSide(matchSide: LineSearchMatch['side'], row: { head: unknown }): DiffSide {
  if (matchSide === 'base' || matchSide === 'left') return 'left';
  if (matchSide === 'head' || matchSide === 'right') return 'right';
  return row.head ? 'right' : 'left'; // 'both' — a rendered match never actually is 'left'/'right', kept total over the whole `LineSearchMatch['side']` union for a caller that just has one in hand.
}

/** One text-node-relative position — {@link locateTextOffset}'s result. */
export interface TextNodePosition {
  nodeIndex: number;
  offsetInNode: number;
}

/**
 * Maps a character `offset` (0-based, UTF-16 code units — same space
 * `lib/search.ts`'s `defaultExtractHtmlText`'s `template.content.textContent`
 * counts in) into a position within one of a sequence of text nodes whose
 * lengths are `nodeLengths`, in document order — the pure half of turning
 * an html match's block-relative `start`/`end` into a DOM `Range` boundary
 * (`components/DiffView/renderedDiffDom.ts`'s `rangeFromTextNodes` supplies
 * the real node lengths, via a `TreeWalker`, and calls this twice, once for
 * `start` and once for `end`). Kept DOM-free (plain numbers in, a plain
 * object out) so the offset math itself is unit-testable without a browser
 * DOM (this app's vitest suite runs under `environment: 'node'`).
 *
 * `boundary` says which side of an EXACT node boundary `offset`
 * should resolve to — the two ends of a `Range` need opposite rules to
 * include a boundary-adjacent node's full text rather than losing it:
 * - `'start'`: resolves to the START of the NEXT node (`offset < end`, so a
 *   boundary itself never matches the EARLIER node) — a `Range`'s start
 *   should never accidentally sit just before the text it's meant to
 *   include.
 * - `'end'`: resolves to the END of the node the boundary belongs to
 *   (`offset <= end`) — a `Range`'s end should include everything up to and
 *   including a boundary that falls exactly at a node's own end.
 *
 * `'start'` falls through the main loop when `offset` lands exactly at the
 * very END of the last node (there is no "next node" to resolve to there) —
 * resolves to that same last position instead of `null`, the one case where
 * `'start'`/`'end'` end up agreeing. Returns `null` for a negative offset,
 * an empty `nodeLengths`, or an offset past the end of every node (a stale/
 * out-of-range match — the diff changed since it was computed), which every
 * caller treats as "nothing to land on" rather than throwing.
 */
export function locateTextOffset(nodeLengths: number[], offset: number, boundary: 'start' | 'end'): TextNodePosition | null {
  if (offset < 0) return null;
  let cumulative = 0;
  for (let i = 0; i < nodeLengths.length; i++) {
    const len = nodeLengths[i]!;
    const end = cumulative + len;
    const matches = boundary === 'start' ? offset < end : offset <= end;
    if (matches) return { nodeIndex: i, offsetInNode: offset - cumulative };
    cumulative = end;
  }
  if (boundary === 'start' && nodeLengths.length > 0 && offset === cumulative) {
    return { nodeIndex: nodeLengths.length - 1, offsetInNode: nodeLengths[nodeLengths.length - 1]! };
  }
  return null;
}
