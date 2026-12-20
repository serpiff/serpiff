import { describe, expect, it } from 'vitest';

import type { DeclEntry, DiffRow, RenderedBlock, QuestionThread, RenderedRow, RowKind, Suggestion, LineThread, ThreadComment, RenderedUnit } from '../api/types';
import { commentableRows } from './comments';
import {
  changedUnits,
  collapseMermaidRows,
  collapseMermaidUnits,
  commentLine,
  computeRenderedRangeLines,
  buildRenderedDisplayItems,
  coveringDeclAtRenderedRow,
  declAnchorRows,
  declRanges,
  findRenderedUnit,
  headerAnchorRow,
  nearestRenderedRow,
  placeRenderedDraft,
  placeRenderedQuestions,
  placeRenderedSuggestions,
  placeRenderedThreads,
  renderedDeclLayout,
  renderedRowFoldedOrHidden,
  renderedUnitKey,
  type DeclRange,
  type RenderedDisplayItem,
  shouldCloseEmptyPopover,
} from './renderedComments';

/** Same convention as `comments.test.ts`'s own `rows()`: `'.'` = context,
 * `'a'` = added, `'r'` = removed, `'m'` = modified, `'w'` = whitespace,
 * line numbers run 1..n on whichever side(s) the kind has. */
function rows(spec: string): DiffRow[] {
  const kinds: Record<string, RowKind> = { '.': 'context', a: 'added', r: 'removed', m: 'modified', w: 'whitespace' };
  return [...spec].map((c, i) => {
    const kind = kinds[c];
    const n = i + 1;
    return {
      left: kind === 'added' ? null : { number: n, text: '' },
      right: kind === 'removed' ? null : { number: n, text: '' },
      kind,
    };
  });
}

function unit(start_line: number, end_line = start_line): RenderedUnit {
  return { start_line, end_line };
}

function htmlBlock(start_line: number, end_line: number, units: RenderedUnit[]): RenderedBlock {
  return { type: 'html', html: '<p></p>', start_line, end_line, units };
}

function codeBlock(start_line: number, end_line: number, units: RenderedUnit[]): RenderedBlock {
  return { type: 'code', lang: null, text: '', start_line, end_line, first_line: start_line, units };
}

/** `text` for a mermaid block of `lineCount` content lines — one throwaway
 * line of text per line, `\n`-joined (no trailing newline, matching the
 * server's own `Block::Code.text`, `crates/core/src/markdown.rs`'s
 * `strip_one_trailing_newline`) — so `text.split('\n').length` (what
 * `RenderedDiff.tsx`'s own `maxLine`/`minLine` formula actually reads)
 * equals `lineCount`. */
function mermaidText(lineCount: number): string {
  return Array.from({ length: lineCount }, (_, i) => `line${i + 1}`).join('\n');
}

/** A CLOSED-fence mermaid block spanning `start_line`..`end_line` (fences
 * included), with per-line `units` for its `lineCount` content lines
 * (`first_line`..`first_line + lineCount - 1`, `first_line = start_line +
 * 1`, `end_line = first_line + lineCount` — the CLOSING fence's own line,
 * one past the last content line — a fenced block's own convention,
 * `crates/core/src/markdown.rs`) — the shape `collapseMermaidUnits`'s own
 * callers see BEFORE collapsing. */
function mermaidBlock(start_line: number, lineCount: number): Extract<RenderedBlock, { type: 'code' }> {
  const first_line = start_line + 1;
  const end_line = first_line + lineCount;
  const units = Array.from({ length: lineCount }, (_, i) => unit(first_line + i));
  return { type: 'code', lang: 'mermaid', text: mermaidText(lineCount), start_line, end_line, first_line, units };
}

/** An UNCLOSED-fence mermaid block ("```mermaid\none\ntwo\n" with no closing
 * "```" at all) — comrak's own `end_line` for a block like this is the LAST
 * CONTENT LINE itself (`first_line + lineCount - 1`), not one past it the
 * way a closed fence's `end_line` (the closing fence's own line) is.
 * Otherwise the same shape as `mermaidBlock` above. */
function unclosedMermaidBlock(start_line: number, lineCount: number): Extract<RenderedBlock, { type: 'code' }> {
  const first_line = start_line + 1;
  const end_line = first_line + lineCount - 1;
  const units = Array.from({ length: lineCount }, (_, i) => unit(first_line + i));
  return { type: 'code', lang: 'mermaid', text: mermaidText(lineCount), start_line, end_line, first_line, units };
}

function row(base: RenderedBlock | null, head: RenderedBlock | null): RenderedRow {
  const status = base && head ? 'modified' : head ? 'added' : base ? 'removed' : 'unchanged';
  return { base, head, status, added: 0, removed: 0 };
}

function threadComment(overrides: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id: 'PRRC_1',
    author: { login: 'noi', avatar_url: '', bot: false },
    created_at: '2026-09-21T00:00:00Z',
    body: 'hi',
    body_rendered: { segments: [{ type: 'html', html: '<p>hi</p>' }] },
    pending: false,
    published_at: null,
    review_id: null,
    url: 'https://github.com/o/r/pull/1#discussion_r1',
    mine: false,
    ...overrides,
  };
}

function thread(overrides: Partial<LineThread> = {}): LineThread {
  return {
    id: 'PRRT_1',
    path: 'a.md',
    subject: 'line',
    side: 'right',
    line: 5,
    start_line: null,
    original_line: 5,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [threadComment()],
    ...overrides,
  };
}

describe('commentLine', () => {
  it('picks the LAST commentable line within a fully-commentable unit range (not the first)', () => {
    const diffRows = rows('.'.repeat(3) + 'a' + '.'.repeat(3)); // change at line 4
    const commentable = commentableRows(diffRows);
    const units = [unit(2, 4)]; // lines 2-4, all within ±3 of the change — every line qualifies
    expect(commentLine(units, 0, 'right', diffRows, commentable)).toBe(4);
  });

  it('skips a non-commentable line within the unit and falls back to an earlier one', () => {
    const diffRows = rows('.'.repeat(3) + 'a' + '.'.repeat(10)); // change at line 4
    const commentable = commentableRows(diffRows);
    // Unit spans lines 5-9: line 7 is within ±3 of the change (commentable),
    // 8 and 9 are not — the LAST commentable one (7) should win, not just
    // "the last line of the unit".
    const units = [unit(5, 9)];
    expect(commentLine(units, 0, 'right', diffRows, commentable)).toBe(7);
  });

  it('LEFT refuses a context line even when it sits right next to a change', () => {
    // row0 context (line 1), row1 modified (line 2), row2 context (line 3)
    // — all three rows are within the ±3 window, but `commentableRows`
    // only ever marks LEFT true on a removed/modified row (never context),
    // so a unit covering just the context line has no LEFT candidate.
    const diffRows = rows('.m.');
    const commentable = commentableRows(diffRows);
    expect(commentLine([unit(1)], 0, 'left', diffRows, commentable)).toBeNull();
    // The modified line itself IS LEFT-commentable.
    expect(commentLine([unit(2)], 0, 'left', diffRows, commentable)).toBe(2);
  });

  it('a unit entirely outside the ±3 context window gives null', () => {
    const diffRows = rows('.'.repeat(10) + 'a' + '.'.repeat(10));
    const commentable = commentableRows(diffRows);
    const units = [unit(1, 2)]; // rows 0-1, far from the change at row 10 (line 11)
    expect(commentLine(units, 0, 'right', diffRows, commentable)).toBeNull();
  });

  it('M4 review fix a4: never returns a line a smaller nested unit of the SAME block owns', () => {
    // "- a\n  - b\n    - c\n" as three nested list items: `a`'s own Unit
    // spans lines 1-3 (comrak: a parent's range includes its children's),
    // `b`'s spans 2-3, `c`'s spans 3-3 — every diff line is commentable
    // (all context, all within the window trivially since there's no
    // change to be near — use an all-`.` diff and treat every row as
    // commentable directly via a hand-built map instead, to isolate this
    // from `commentableRows`' own ±3 windowing).
    const diffRows = rows('...');
    const commentable = new Map([
      [0, { left: true, right: true }],
      [1, { left: true, right: true }],
      [2, { left: true, right: true }],
    ]);
    const units = [unit(1, 3), unit(2, 3), unit(3, 3)]; // a, b, c — document order
    // `a` (index 0) only OWNS line 1 — lines 2 and 3 belong to `b`/`c`.
    expect(commentLine(units, 0, 'right', diffRows, commentable)).toBe(1);
    // `b` (index 1) only owns line 2 — line 3 belongs to `c`.
    expect(commentLine(units, 1, 'right', diffRows, commentable)).toBe(2);
    // `c` (index 2) owns line 3, same as before.
    expect(commentLine(units, 2, 'right', diffRows, commentable)).toBe(3);
    // The invariant the fix promises: feeding each result back into
    // `findRenderedUnit` resolves to the SAME unit that produced it.
    const renderedRows = [row(null, { type: 'html', html: '', start_line: 1, end_line: 3, units })];
    for (let i = 0; i < units.length; i++) {
      const line = commentLine(units, i, 'right', diffRows, commentable);
      expect(line).not.toBeNull();
      expect(findRenderedUnit(renderedRows, 'right', line!)).toEqual({ rowIndex: 0, side: 'right', unitIndex: i });
    }
  });

  it('a4: a childless unit still resolves to its own last line normally', () => {
    const diffRows = rows('...');
    const commentable = new Map([[2, { left: true, right: true }]]);
    expect(commentLine([unit(1, 3)], 0, 'right', diffRows, commentable)).toBe(3);
  });

  describe('maxLine (M4 #128, mermaid)', () => {
    it('without maxLine, a unit spanning past its "content" still returns its own last commentable line', () => {
      // Every line commentable — without `maxLine`, the scan starts at the
      // unit's own `end_line` (line 5, the "fence").
      const diffRows = rows('.....');
      const commentable = new Map([
        [0, { left: true, right: true }],
        [1, { left: true, right: true }],
        [2, { left: true, right: true }],
        [3, { left: true, right: true }],
        [4, { left: true, right: true }],
      ]);
      expect(commentLine([unit(1, 5)], 0, 'right', diffRows, commentable)).toBe(5);
    });

    it('with maxLine, starts the scan there instead of the unit\'s own end_line', () => {
      // Same unit/diff as above, but capped at line 4 (the "last content
      // line" one above the "closing fence", line 5) — mermaid's own case.
      const diffRows = rows('.....');
      const commentable = new Map([
        [0, { left: true, right: true }],
        [1, { left: true, right: true }],
        [2, { left: true, right: true }],
        [3, { left: true, right: true }],
        [4, { left: true, right: true }],
      ]);
      expect(commentLine([unit(1, 5)], 0, 'right', diffRows, commentable, 4)).toBe(4);
    });

    it('falls back below maxLine when that exact line is not itself commentable', () => {
      const diffRows = rows('.....');
      const commentable = new Map([[2, { left: true, right: true }]]); // only line 3
      expect(commentLine([unit(1, 5)], 0, 'right', diffRows, commentable, 4)).toBe(3);
    });

    it('a maxLine at or past end_line changes nothing (never widens the scan)', () => {
      const diffRows = rows('.....');
      const commentable = new Map([[4, { left: true, right: true }]]); // only line 5
      expect(commentLine([unit(1, 5)], 0, 'right', diffRows, commentable, 10)).toBe(5);
    });

    it('minLine stops the scan there — never falls through to a lower (e.g. fence) line', () => {
      // Unit spans 1-5; only line 1 (the "fence") is commentable. Without a
      // `minLine`, the scan would walk all the way down to it and return 1.
      const diffRows = rows('.....');
      const commentable = new Map([[0, { left: true, right: true }]]); // only line 1
      expect(commentLine([unit(1, 5)], 0, 'right', diffRows, commentable)).toBe(1);
      expect(commentLine([unit(1, 5)], 0, 'right', diffRows, commentable, undefined, 2)).toBeNull();
    });

    it('a minLine at or below start_line changes nothing (never narrows past the unit\'s own start)', () => {
      const diffRows = rows('.....');
      const commentable = new Map([[0, { left: true, right: true }]]); // only line 1
      expect(commentLine([unit(1, 5)], 0, 'right', diffRows, commentable, undefined, -10)).toBe(1);
    });
  });

  describe('maxLine/minLine for an UNCLOSED mermaid fence (comrak\'s own end_line IS the last content line)', () => {
    it('a 3-line unclosed block: end_line - 1 would be wrong (one line short) — the text-length formula is correct', () => {
      // Opening fence at line 10, content 11-13, NO closing fence — comrak's
      // own `end_line` for the block is 13 (the last content line itself),
      // not 14. `RenderedDiff.tsx`'s own formula:
      // `first_line + text.split('\n').length - 1` = 11 + 3 - 1 = 13.
      const block = unclosedMermaidBlock(10, 3);
      expect(block.end_line).toBe(13); // sanity: NOT 14 (`start_line + lineCount + 1`, the closed-fence shape)
      const diffRows = rows('.'.repeat(13));
      const commentable = new Map(Array.from({ length: 13 }, (_, i) => [i, { left: true, right: true }] as const));
      const collapsed = collapseMermaidUnits(block);
      // The WRONG pre-fix formula (`end_line - 1` = 12) would have picked
      // line 12 instead of the actual last content line, 13.
      expect(commentLine(collapsed.units, 0, 'right', diffRows, commentable, block.end_line - 1)).toBe(12);
      const maxLine = block.first_line + block.text.split('\n').length - 1;
      expect(maxLine).toBe(13);
      expect(commentLine(collapsed.units, 0, 'right', diffRows, commentable, maxLine, block.first_line)).toBe(13);
    });

    it('a ONE-line unclosed block: end_line - 1 would land on the OPENING FENCE line itself', () => {
      // Opening fence at line 5, ONE content line (6), no closing fence —
      // comrak's own `end_line` is 6. The old `end_line - 1` = 5 is
      // `start_line` — the fence itself.
      const block = unclosedMermaidBlock(5, 1);
      expect(block.end_line).toBe(6);
      expect(block.first_line).toBe(6);
      const collapsed = collapseMermaidUnits(block);
      const maxLine = block.first_line + block.text.split('\n').length - 1;
      const minLine = block.first_line;
      expect(maxLine).toBe(6);
      expect(minLine).toBe(6);

      const diffRows = rows('.....a'); // lines 1-6, line 6 commentable (added)
      const commentableLine6 = new Map([[5, { left: false, right: true }]]); // only line 6
      expect(commentLine(collapsed.units, 0, 'right', diffRows, commentableLine6, maxLine, minLine)).toBe(6);

      // The fence line (5) is never reachable even if IT were the only
      // commentable line — `minLine` stops the scan at 6.
      const commentableOnlyFence = new Map([[4, { left: true, right: true }]]); // only line 5
      expect(commentLine(collapsed.units, 0, 'right', diffRows, commentableOnlyFence, maxLine, minLine)).toBeNull();
    });

    it('no commentable content line at all: returns null rather than falling through to a fence line', () => {
      const block = mermaidBlock(1, 3); // closed fence: 1, content 2-4, closing fence 5
      const collapsed = collapseMermaidUnits(block);
      // Only the FENCES (lines 1 and 5) are commentable — no content line.
      const diffRows = rows('.....');
      const commentable = new Map([
        [0, { left: true, right: true }],
        [4, { left: true, right: true }],
      ]);
      const maxLine = block.first_line + block.text.split('\n').length - 1;
      const minLine = block.first_line;
      expect(commentLine(collapsed.units, 0, 'right', diffRows, commentable, maxLine, minLine)).toBeNull();
    });
  });
});

describe('collapseMermaidUnits (M4 #128, docs/design.md §19 "mermaid" d1)', () => {
  it('collapses a mermaid block\'s per-line units into one spanning the WHOLE block, fences included', () => {
    const block = mermaidBlock(10, 3); // fence at 10, content 11-13, closing fence at 14
    const collapsed = collapseMermaidUnits(block);
    expect(collapsed.type).toBe('code');
    expect(collapsed.units).toEqual([{ start_line: 10, end_line: 14 }]);
    // The block's own fields (text/lang/start_line/end_line/first_line)
    // are untouched — only `units` changes.
    expect(collapsed).toMatchObject({ start_line: 10, end_line: 14, first_line: 11, lang: 'mermaid' });
  });

  it('is a no-op for a non-mermaid code block', () => {
    const block = codeBlock(1, 3, [unit(1), unit(2), unit(3)]);
    expect(collapseMermaidUnits(block)).toBe(block); // same reference — never even copies
  });

  it('is a no-op for an html block', () => {
    const block = htmlBlock(1, 3, [unit(1, 3)]);
    expect(collapseMermaidUnits(block)).toBe(block);
  });

  it('is a no-op for an EMPTY mermaid block (zero units) — d1\'s own "falls back to the code display" case', () => {
    const block = mermaidBlock(10, 0);
    expect(block.units).toEqual([]);
    expect(collapseMermaidUnits(block)).toBe(block);
  });

  it('a single-content-line mermaid block still collapses to its own full (fence-included) range', () => {
    const block = mermaidBlock(1, 1); // fence 1, content line 2, closing fence 3
    expect(collapseMermaidUnits(block).units).toEqual([{ start_line: 1, end_line: 3 }]);
  });
});

describe('collapseMermaidRows (the ONE place every reader\'s collapse happens)', () => {
  it('collapses a mermaid block on either side of a row', () => {
    const rowsIn = [row(mermaidBlock(1, 2), mermaidBlock(1, 2))];
    const [collapsed] = collapseMermaidRows(rowsIn);
    expect(collapsed!.base!.units).toEqual([{ start_line: 1, end_line: 4 }]);
    expect(collapsed!.head!.units).toEqual([{ start_line: 1, end_line: 4 }]);
  });

  it('leaves a row with no mermaid blocks at all untouched (same row reference)', () => {
    const plainRow = row(htmlBlock(1, 3, [unit(1, 3)]), htmlBlock(1, 3, [unit(1, 3)]));
    const rowsIn = [plainRow];
    const out = collapseMermaidRows(rowsIn);
    expect(out[0]).toBe(plainRow);
  });

  it('returns the SAME array reference when nothing in the whole file needed collapsing', () => {
    const rowsIn = [row(htmlBlock(1, 3, [unit(1, 3)]), null)];
    expect(collapseMermaidRows(rowsIn)).toBe(rowsIn);
  });

  it('a null side stays null', () => {
    const rowsIn = [row(null, mermaidBlock(1, 2))];
    const [collapsed] = collapseMermaidRows(rowsIn);
    expect(collapsed!.base).toBeNull();
    expect(collapsed!.head!.units).toEqual([{ start_line: 1, end_line: 4 }]);
  });

  it('a thread on a mermaid fence line resolves to the SAME unit whichever reader asks — RenderedDiff.tsx (the fetching, enabled:true caller) and FileDiffSection.tsx (the read-only, enabled:false cache reader) both go through this same collapse, so there is no "raw" reader left to disagree with the "collapsed" one', () => {
    // A thread on the block's fence line (line 1) isn't covered by any of
    // the raw PER-LINE units at all (those only cover the CONTENT lines
    // 2-3) — it resolves to `null` (the tail) under the raw rows, but to
    // the single merged unit under the collapsed ones. `useRenderedDiff`'s
    // own `select` (`api/queries.ts`) runs `collapseMermaidRows` ONCE for
    // every caller, so both "readers" below are really the exact same
    // collapsed rows and can't land on different answers.
    const diffRows = rows('....'); // lines 1 (fence) .. 4 (closing fence), all context
    const rawRows = [row(null, mermaidBlock(1, 2))]; // fence 1, content 2-3, closing fence 4
    const collapsedForFetcher = collapseMermaidRows(rawRows); // "RenderedDiff.tsx"
    const collapsedForCacheReader = collapseMermaidRows(rawRows); // "FileDiffSection.tsx"
    const threadOnFence = thread({ side: 'right', line: 1 });
    const placedByFetcher = placeRenderedThreads([threadOnFence], collapsedForFetcher, diffRows, true);
    const placedByCacheReader = placeRenderedThreads([threadOnFence], collapsedForCacheReader, diffRows, true);
    expect(placedByFetcher.tail).toHaveLength(0);
    expect(placedByCacheReader.tail).toHaveLength(0);
    const key = renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 });
    expect(placedByFetcher.byUnit.get(key)?.map((t) => t.id)).toEqual([threadOnFence.id]);
    expect(placedByCacheReader.byUnit.get(key)?.map((t) => t.id)).toEqual([threadOnFence.id]);
    // The RAW (uncollapsed) rows send it to the tail instead — the
    // collapse above is what actually changes the outcome, not a vacuous
    // assertion.
    const placedRaw = placeRenderedThreads([threadOnFence], rawRows, diffRows, true);
    expect(placedRaw.byUnit.size).toBe(0);
    expect(placedRaw.tail).toEqual([threadOnFence]);
  });
});

describe('changedUnits', () => {
  it('a table: only the one changed row is marked, not the header or an unchanged row', () => {
    // line1 header, line2 delimiter (no unit of its own), line3 unchanged
    // row, line4 changed row.
    const diffRows = rows('...a');
    const block = htmlBlock(1, 4, [unit(1, 1), unit(3, 3), unit(4, 4)]);
    expect(changedUnits(block, 'right', diffRows)).toEqual(new Set([2]));
  });

  it('a nested list: only the innermost changed item is marked, not its parent', () => {
    // line1 the parent item's own text (unchanged), line2 a nested child
    // item's own text (changed) — the parent's own unit range (1-3) also
    // CONTAINS line2, but only the smaller child unit should be marked.
    const diffRows = rows('.a.');
    const block = htmlBlock(1, 3, [unit(1, 3), unit(2, 2)]);
    expect(changedUnits(block, 'right', diffRows)).toEqual(new Set([1]));
  });

  it('a code block: only the one changed line is marked', () => {
    const diffRows = rows('.r.');
    const block = codeBlock(1, 3, [unit(1, 1), unit(2, 2), unit(3, 3)]);
    expect(changedUnits(block, 'left', diffRows)).toEqual(new Set([1]));
  });

  it('an added-only paragraph: its single whole-block unit is marked', () => {
    const diffRows = rows('aaa');
    const block = htmlBlock(1, 3, [unit(1, 3)]);
    expect(changedUnits(block, 'right', diffRows)).toEqual(new Set([0]));
    // Nothing on the LEFT side at all — an added line has no left row.
    expect(changedUnits(block, 'left', diffRows)).toEqual(new Set());
  });

  it('a modified line counts on BOTH sides', () => {
    const diffRows = rows('.m.');
    const block = htmlBlock(1, 3, [unit(1, 3)]);
    expect(changedUnits(block, 'left', diffRows)).toEqual(new Set([0]));
    expect(changedUnits(block, 'right', diffRows)).toEqual(new Set([0]));
  });

  /** docs/design.md §2 "インデントだけの変更": a `whitespace` row (a pure
   * reindent — Markdown normalizes leading whitespace like every other
   * path, no exclusion list) is a real change on BOTH sides, same as
   * `modified` — the block/unit it falls in should still get tinted, not
   * treated as if nothing changed. */
  it('a whitespace-only line counts on BOTH sides, same as modified', () => {
    const diffRows = rows('.w.');
    const block = htmlBlock(1, 3, [unit(1, 3)]);
    expect(changedUnits(block, 'left', diffRows)).toEqual(new Set([0]));
    expect(changedUnits(block, 'right', diffRows)).toEqual(new Set([0]));
  });

  it('an unchanged block has nothing changed on either side', () => {
    const diffRows = rows('...');
    const block = htmlBlock(1, 3, [unit(1, 3)]);
    expect(changedUnits(block, 'left', diffRows)).toEqual(new Set());
    expect(changedUnits(block, 'right', diffRows)).toEqual(new Set());
  });
});

describe('findRenderedUnit', () => {
  it('finds the sole unit of a whole-block (paragraph) unit', () => {
    const renderedRows = [row(null, htmlBlock(1, 3, [unit(1, 3)]))];
    expect(findRenderedUnit(renderedRows, 'right', 2)).toEqual({ rowIndex: 0, side: 'right', unitIndex: 0 });
  });

  it('returns null for a line in no unit at all (e.g. a table delimiter row)', () => {
    // A table block's units skip the delimiter row (line 2) entirely.
    const renderedRows = [row(null, htmlBlock(1, 3, [unit(1), unit(3)]))];
    expect(findRenderedUnit(renderedRows, 'right', 2)).toBeNull();
  });

  it('picks the INNERMOST (smallest) unit for a nested list item', () => {
    // A parent item spanning 1-5 containing a nested item spanning 3-4.
    const renderedRows = [row(null, htmlBlock(1, 5, [unit(1, 5), unit(3, 4)]))];
    expect(findRenderedUnit(renderedRows, 'right', 3)).toEqual({ rowIndex: 0, side: 'right', unitIndex: 1 });
    // A line only the parent covers still resolves to the parent.
    expect(findRenderedUnit(renderedRows, 'right', 5)).toEqual({ rowIndex: 0, side: 'right', unitIndex: 0 });
  });

  it('picks the innermost among several levels of nesting', () => {
    const renderedRows = [
      row(null, htmlBlock(1, 10, [unit(1, 10), unit(2, 8), unit(4, 6)])), // grandparent/parent/child
    ];
    expect(findRenderedUnit(renderedRows, 'right', 5)).toEqual({ rowIndex: 0, side: 'right', unitIndex: 2 });
  });

  it('on a size tie, picks the LATER unit in document order', () => {
    // Two units of the exact same size both covering the same line — not a
    // shape `render_blocks` itself would ever produce, but exercises the
    // tie-break directly.
    const tiedRows = [row(null, htmlBlock(1, 1, [unit(1, 1), unit(1, 1)]))];
    expect(findRenderedUnit(tiedRows, 'right', 1)).toEqual({ rowIndex: 0, side: 'right', unitIndex: 1 });
  });

  it('returns null when the side has no block on any row', () => {
    const renderedRows = [row(null, htmlBlock(1, 3, [unit(1, 3)]))];
    expect(findRenderedUnit(renderedRows, 'left', 2)).toBeNull();
  });
});

describe('placeRenderedThreads', () => {
  it('places a plain thread on its unit', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const t = thread({ side: 'right', line: 3 });
    const { byUnit, tail } = placeRenderedThreads([t], renderedRows, diffRows, true);
    expect(tail).toHaveLength(0);
    expect(byUnit.get(renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 }))).toEqual([t]);
  });

  it('sends a thread on a table delimiter line (no unit) to the tail', () => {
    const diffRows = rows('...');
    const renderedRows = [row(null, htmlBlock(1, 3, [unit(1), unit(3)]))]; // line 2 (delimiter) has no unit
    const t = thread({ side: 'right', line: 2 });
    const { byUnit, tail } = placeRenderedThreads([t], renderedRows, diffRows, true);
    expect(byUnit.size).toBe(0);
    expect(tail).toEqual([t]);
  });

  it('sends a purely-published outdated thread to `outdated`, not the tail', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const t = thread({ side: 'right', line: null, outdated: true });
    const { byUnit, tail, outdated } = placeRenderedThreads([t], renderedRows, diffRows, true);
    expect(byUnit.size).toBe(0);
    expect(tail).toHaveLength(0);
    expect(outdated).toEqual([t]);
  });

  it('keeps an outdated thread with the viewer\'s own pending comment in the tail', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const t = thread({
      side: 'right',
      line: null,
      outdated: true,
      comments: [threadComment({ pending: true, mine: true })],
    });
    const { tail, outdated } = placeRenderedThreads([t], renderedRows, diffRows, true);
    expect(tail).toEqual([t]);
    expect(outdated).toHaveLength(0);
  });

  it('sends every thread to the tail when the head does not match', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const t = thread({ side: 'right', line: 3 });
    const { byUnit, tail } = placeRenderedThreads([t], renderedRows, diffRows, false);
    expect(byUnit.size).toBe(0);
    expect(tail).toEqual([t]);
  });

  it('sends a thread whose line is not in this file at all to the tail (e.g. created from the raw view elsewhere)', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const t = thread({ side: 'right', line: 999 });
    const { byUnit, tail } = placeRenderedThreads([t], renderedRows, diffRows, true);
    expect(byUnit.size).toBe(0);
    expect(tail).toEqual([t]);
  });

  it('stacks multiple threads on the same unit, in input order', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const t1 = thread({ id: 't1', side: 'right', line: 2 });
    const t2 = thread({ id: 't2', side: 'right', line: 3 });
    const { byUnit } = placeRenderedThreads([t1, t2], renderedRows, diffRows, true);
    expect(byUnit.get(renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 }))?.map((t) => t.id)).toEqual([
      't1',
      't2',
    ]);
  });

  it('M4 #128 (mermaid): gathers threads on EVERY line of the block — both fences and content — onto its one collapsed unit', () => {
    // A 3-line mermaid block: opening fence line 1, content 2-4, closing
    // fence line 5 (`mermaidBlock(1, 3)`). Uses `collapseMermaidUnits`
    // first — the same step `RenderedDiff.tsx` applies to `renderedRows`
    // before anything else here ever sees them.
    const diffRows = rows('.....');
    const renderedRows = [row(null, collapseMermaidUnits(mermaidBlock(1, 3)))];
    const onFence = thread({ id: 'fence', side: 'right', line: 1 }); // the OPENING fence
    const onClosingFence = thread({ id: 'closing', side: 'right', line: 5 }); // the CLOSING fence
    const onContent = thread({ id: 'content', side: 'right', line: 3 });
    const { byUnit, tail } = placeRenderedThreads([onFence, onClosingFence, onContent], renderedRows, diffRows, true);
    expect(tail).toHaveLength(0);
    const key = renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 });
    expect(byUnit.get(key)?.map((t) => t.id)).toEqual(['fence', 'closing', 'content']);
  });
});

describe('placeRenderedSuggestions (Issue #347)', () => {
  function suggestion(id: number, side: 'left' | 'right', line: number): Suggestion {
    return {
      id,
      run_id: 1,
      path: 'a.md',
      side,
      line,
      start_line: null,
      body: 'b',
      body_html: '<p>b</p>',
      contains_link: false,
      state: 'open',
      head_sha: 'h'.repeat(40),
      merge_base_sha: 'm'.repeat(40),
      decided_at: null,
      accepted_comment_id: null,
    };
  }

  it('places a suggestion on the same unit a thread on that line would land on', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const byUnit = placeRenderedSuggestions([suggestion(1, 'right', 3), suggestion(2, 'right', 2)], renderedRows, diffRows);
    const key = renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 });
    expect([...byUnit.keys()]).toEqual([key]);
    expect(byUnit.get(key)?.map((s) => s.id)).toEqual([1, 2]);
    const thread1 = thread({ side: 'right', line: 3 });
    expect([...placeRenderedThreads([thread1], renderedRows, diffRows, true).byUnit.keys()]).toEqual([key]);
  });

  it('leaves out a suggestion on a line no unit contains (there is no tail for it)', () => {
    const diffRows = rows('...');
    const renderedRows = [row(null, htmlBlock(1, 3, [unit(1), unit(3)]))];
    expect(placeRenderedSuggestions([suggestion(1, 'right', 2)], renderedRows, diffRows).size).toBe(0);
  });

  it('leaves out a suggestion whose line is not in the diff at all', () => {
    const diffRows = rows('..');
    const renderedRows = [row(null, htmlBlock(1, 2, [unit(1, 2)]))];
    expect(placeRenderedSuggestions([suggestion(1, 'right', 40)], renderedRows, diffRows).size).toBe(0);
  });
});

describe('placeRenderedQuestions (Issue #774)', () => {
  function question(id: number, side: 'left' | 'right', line: number): QuestionThread {
    return {
      id,
      path: 'a.md',
      side,
      line,
      start_line: null,
      head_sha: 'h'.repeat(40),
      merge_base_sha: 'm'.repeat(40),
      is_current: true,
      created_at: '2026-10-14T06:10:00Z',
      turns: [],
    };
  }

  it('places a thread on the same unit a thread on that line would land on', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const byUnit = placeRenderedQuestions([question(1, 'right', 3), question(2, 'right', 2)], renderedRows, diffRows);
    const key = renderedUnitKey({ rowIndex: 0, side: 'right', unitIndex: 0 });
    expect([...byUnit.keys()]).toEqual([key]);
    expect(byUnit.get(key)?.map((q) => q.id)).toEqual([1, 2]);
  });

  it('leaves out a thread on a line no unit contains, or one the diff lacks (there is no tail for it)', () => {
    const diffRows = rows('...');
    const renderedRows = [row(null, htmlBlock(1, 3, [unit(1), unit(3)]))];
    expect(placeRenderedQuestions([question(1, 'right', 2)], renderedRows, diffRows).size).toBe(0);
    expect(placeRenderedQuestions([question(2, 'right', 40)], renderedRows, diffRows).size).toBe(0);
  });
});

describe('placeRenderedDraft (M4 review fix a5: the one function both RenderedDiff.tsx and FileDiffSection.tsx call)', () => {
  it('a NEW draft on a commentable line that resolves to a unit is inline', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const commentable = commentableRows(diffRows);
    expect(placeRenderedDraft('right', 2, renderedRows, diffRows, commentable)).toEqual({
      kind: 'inline',
      ref: { rowIndex: 0, side: 'right', unitIndex: 0 },
    });
  });

  it('a commentable line with no unit at all (e.g. a blank line between blocks) is not_rendered', () => {
    const diffRows = rows('.....');
    const renderedRows = [row(null, htmlBlock(1, 1, [unit(1)])), row(null, htmlBlock(3, 3, [unit(3)]))];
    // Hand-built map: line 2 (a blank separator between the two blocks) is
    // commentable in the diff itself, but belongs to no Markdown `Unit`.
    const commentable = new Map([[1, { left: true, right: true }]]);
    expect(placeRenderedDraft('right', 2, renderedRows, diffRows, commentable)).toEqual({ kind: 'not_rendered' });
  });

  it('a line that is not commentable at all is orphan, even if it happens to sit inside some unit range', () => {
    const diffRows = rows('.'.repeat(20)); // no change anywhere — nothing is commentable
    const renderedRows = [row(null, htmlBlock(1, 20, [unit(1, 20)]))];
    const commentable = commentableRows(diffRows);
    expect(placeRenderedDraft('right', 10, renderedRows, diffRows, commentable)).toEqual({ kind: 'orphan' });
  });

  it('a line no longer in the diff at all is orphan', () => {
    const diffRows = rows('.aa.');
    const renderedRows = [row(null, htmlBlock(2, 3, [unit(2, 3)]))];
    const commentable = commentableRows(diffRows);
    expect(placeRenderedDraft('right', 999, renderedRows, diffRows, commentable)).toEqual({ kind: 'orphan' });
  });
});

// M4 "Markdown" k3 stage c (#37, docs/design.md §19 "宣言").
function decl(overrides: Partial<DeclEntry> & Pick<DeclEntry, 'key'>): DeclEntry {
  return {
    kind: 'section',
    name: overrides.key,
    status: 'modified',
    segments: [{ start: 0, end: 1 }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
    ...overrides,
  };
}

describe('declAnchorRows', () => {
  it('resolves a section decl to the rendered row whose head-side block contains its heading line', () => {
    const diffRows = rows('.m.'); // row index 1 (0-based) is the modified heading line
    const renderedRows = [
      row(htmlBlock(1, 1, [unit(1, 1)]), null),
      row(htmlBlock(2, 2, [unit(2, 2)]), htmlBlock(2, 2, [unit(2, 2)])),
      row(null, htmlBlock(3, 3, [unit(3, 3)])),
    ];
    const decls = [decl({ key: 'h1:a', segments: [{ start: 1, end: 2 }] })];
    expect(declAnchorRows(decls, diffRows, renderedRows)).toEqual({ anchors: [{ decl: decls[0], rowIndex: 1 }], orphans: [] });
  });

  it('resolves a deleted section via the base side, since it has no head side at all', () => {
    const diffRows = rows('.r.'); // row index 1 is removed-only (base side only)
    const renderedRows = [
      row(htmlBlock(1, 1, [unit(1, 1)]), htmlBlock(1, 1, [unit(1, 1)])),
      row(htmlBlock(2, 2, [unit(2, 2)]), null),
      row(htmlBlock(3, 3, [unit(3, 3)]), htmlBlock(3, 3, [unit(3, 3)])),
    ];
    const decls = [decl({ key: 'h1:gone', status: 'deleted', segments: [{ start: 1, end: 2 }] })];
    expect(declAnchorRows(decls, diffRows, renderedRows)).toEqual({ anchors: [{ decl: decls[0], rowIndex: 1 }], orphans: [] });
  });

  it('skips a non-section decl (Markdown\'s own file-level header/front matter) entirely — not even an orphan', () => {
    const diffRows = rows('.');
    const renderedRows = [row(htmlBlock(1, 1, [unit(1, 1)]), htmlBlock(1, 1, [unit(1, 1)]))];
    const decls = [decl({ key: 'header', kind: 'header', segments: [{ start: 0, end: 1 }] })];
    expect(declAnchorRows(decls, diffRows, renderedRows)).toEqual({ anchors: [], orphans: [] });
  });

  it('sends a decl with no segments at all (defensive only as of #166 — the real API never sends one) to orphans, not anchors', () => {
    const diffRows = rows('.');
    const renderedRows = [row(htmlBlock(1, 1, [unit(1, 1)]), htmlBlock(1, 1, [unit(1, 1)]))];
    const decls = [decl({ key: 'h1:old', status: 'deleted', segments: [] })];
    expect(declAnchorRows(decls, diffRows, renderedRows)).toEqual({ anchors: [], orphans: [decls[0]] });
  });

  it('sorts the anchors by rowIndex ascending, regardless of the input order', () => {
    const diffRows = rows('mm'); // two modified heading lines, rows 0 and 1
    const renderedRows = [
      row(htmlBlock(1, 1, [unit(1, 1)]), htmlBlock(1, 1, [unit(1, 1)])),
      row(htmlBlock(2, 2, [unit(2, 2)]), htmlBlock(2, 2, [unit(2, 2)])),
    ];
    const decls = [
      decl({ key: 'h1:second', segments: [{ start: 1, end: 2 }] }),
      decl({ key: 'h1:first', segments: [{ start: 0, end: 1 }] }),
    ];
    expect(declAnchorRows(decls, diffRows, renderedRows).anchors.map((a) => a.decl.key)).toEqual(['h1:first', 'h1:second']);
  });

  // M4 review fix B6.
  it('sends a decl to orphans when its resolved unit does not actually START at the heading line', () => {
    const diffRows = rows('.m.'); // heading line is row index 1 -> raw line 2
    const renderedRows = [
      row(htmlBlock(1, 1, [unit(1, 1)]), null),
      // The head block's own SOLE unit spans lines 1-3, not starting at
      // line 2 (the heading's own line) — e.g. a modified-block pairing
      // that folded the heading into a larger body unit instead of keeping
      // it as its own one-line unit.
      row(htmlBlock(2, 2, [unit(2, 2)]), htmlBlock(1, 3, [unit(1, 3)])),
      row(null, htmlBlock(3, 3, [unit(3, 3)])),
    ];
    const decls = [decl({ key: 'h1:a', segments: [{ start: 1, end: 2 }] })];
    expect(declAnchorRows(decls, diffRows, renderedRows)).toEqual({ anchors: [], orphans: [decls[0]] });
  });

  // M4 review fix B6 — the scenario the review itself named: base `## Gone`
  // (followed by `g1`, `g2`) vs head `## New` (followed by `n`), diffed as
  // two MODIFIED (paired) rows — both the deleted "Gone" decl and the added
  // "New" decl have `segments[0].start` pointing at that SAME shared row
  // (each side's own heading lives in it), so both resolve to the exact
  // same `rowIndex`. Only the first (by `decls` order — the API lists
  // changed/current sections before stale deleted ones, so this naturally
  // prefers "New" over "Gone") keeps it; the other becomes an orphan rather
  // than silently overwriting the first in a `rowIndex -> decl` map.
  it('keeps only the FIRST of two sections that resolve to the same row; the other becomes an orphan', () => {
    const diffRows = rows('mmr'); // row0: heading pair, row1: body pair, row2: base-only tail
    const renderedRows = [
      row(htmlBlock(1, 1, [unit(1, 1)]), htmlBlock(1, 1, [unit(1, 1)])), // "Gone" / "New"
      row(htmlBlock(2, 2, [unit(2, 2)]), htmlBlock(2, 2, [unit(2, 2)])), // "g1" / "n"
      row(htmlBlock(3, 3, [unit(3, 3)]), null), // "g2", base only
    ];
    const decls = [
      decl({ key: 'h2:new', status: 'added', segments: [{ start: 0, end: 2 }] }),
      decl({ key: 'h2:gone', status: 'deleted', segments: [{ start: 0, end: 3 }] }),
    ];
    expect(declAnchorRows(decls, diffRows, renderedRows)).toEqual({
      anchors: [{ decl: decls[0], rowIndex: 0 }],
      orphans: [decls[1]],
    });
  });
});

describe('declRanges', () => {
  it('each range spans from its own anchor up to the next anchor, the last one to the end of the file', () => {
    const decls = [decl({ key: 'a' }), decl({ key: 'b' }), decl({ key: 'c' })];
    const anchors = [
      { decl: decls[0]!, rowIndex: 0 },
      { decl: decls[1]!, rowIndex: 3 },
      { decl: decls[2]!, rowIndex: 5 },
    ];
    expect(declRanges(anchors, 8)).toEqual([
      { decl: decls[0], start: 0, end: 3 },
      { decl: decls[1], start: 3, end: 5 },
      { decl: decls[2], start: 5, end: 8 },
    ]);
  });

  it('a single anchor spans from its own row to the end of the file', () => {
    const decls = [decl({ key: 'only' })];
    expect(declRanges([{ decl: decls[0]!, rowIndex: 2 }], 6)).toEqual([{ decl: decls[0], start: 2, end: 6 }]);
  });

  it('no anchors produces no ranges', () => {
    expect(declRanges([], 10)).toEqual([]);
  });
});

// M4 review fix B1.
describe('renderedRowFoldedOrHidden', () => {
  // row0: preamble (unchanged, before any heading) — row1: the "Section"
  // heading (unchanged status by default from `row()`, but the DECL's own
  // status is set per test via `decl()`) — row2: its own body row.
  const diffRows = rows('..r'); // line 3 (row index 2) is the only "changed" row, so `commentableRows`-style tests aren't needed here
  const renderedRows = [
    row(htmlBlock(1, 1, [unit(1, 1)]), htmlBlock(1, 1, [unit(1, 1)])),
    row(htmlBlock(2, 2, [unit(2, 2)]), htmlBlock(2, 2, [unit(2, 2)])), // the heading
    row(htmlBlock(3, 3, [unit(3, 3)]), null), // its own body row
  ];
  const decls = [decl({ key: 'h1:section', status: 'modified', segments: [{ start: 1, end: 3 }] })];

  it('is false for the preamble (before the first heading) when there is no header decl', () => {
    expect(renderedRowFoldedOrHidden(decls, diffRows, renderedRows, false, 0)).toBe(false);
  });

  it('is false while the decl is expanded, not hidden', () => {
    expect(renderedRowFoldedOrHidden(decls, diffRows, renderedRows, false, 2)).toBe(false);
  });

  it('is true for every row in a FOLDED (server `collapsed`) decl\'s range', () => {
    const folded = [decl({ key: 'h1:section', status: 'modified', segments: [{ start: 1, end: 3 }], collapsed: true })];
    expect(renderedRowFoldedOrHidden(folded, diffRows, renderedRows, false, 1)).toBe(true);
    expect(renderedRowFoldedOrHidden(folded, diffRows, renderedRows, false, 2)).toBe(true);
  });

  it('is true when hideViewed hides a viewed, not-changed-since-viewed decl', () => {
    const viewed = [
      decl({ key: 'h1:section', status: 'modified', segments: [{ start: 1, end: 3 }], viewed: true, changed_since_viewed: false }),
    ];
    expect(renderedRowFoldedOrHidden(viewed, diffRows, renderedRows, true, 2)).toBe(true);
    expect(renderedRowFoldedOrHidden(viewed, diffRows, renderedRows, false, 2)).toBe(false); // hideViewed itself off.
  });

  it('is false when `decls` is null, regardless of folding', () => {
    expect(renderedRowFoldedOrHidden(null, diffRows, renderedRows, false, 2)).toBe(false);
  });
});

// #650, docs/design.md §19: the front matter's badge + checkbox row.
describe('headerAnchorRow', () => {
  // row0, row1: unchanged front matter blocks — row2: a changed front matter
  // block — row3: the first heading (a section anchor).
  const same = (n: number) => row(htmlBlock(n, n, [unit(n, n)]), htmlBlock(n, n, [unit(n, n)]));
  const diffRows = rows('..m.');
  const renderedRows = [same(1), same(2), same(3), same(4)];
  const header = (overrides: Partial<DeclEntry> = {}) =>
    decl({ key: 'header', kind: 'header', status: 'modified', segments: [{ start: 0, end: 3 }], ...overrides });
  const section = decl({ key: 'h1:a', segments: [{ start: 3, end: 4 }], status: 'unchanged' });

  it('anchors on the row of the first changed unit, not the first row of the range', () => {
    const decls = [header(), section];
    expect(headerAnchorRow(decls, diffRows, renderedRows, new Set())).toEqual({ decl: decls[0], rowIndex: 2 });
  });

  it('draws nothing for an unchanged header or when there is no header', () => {
    expect(headerAnchorRow([header({ status: 'unchanged' })], diffRows, renderedRows, new Set())).toBeNull();
    expect(headerAnchorRow([section], diffRows, renderedRows, new Set())).toBeNull();
  });

  it('uses the base side for a deleted header', () => {
    const rowsR = rows('.r');
    const rr = [same(1), row(htmlBlock(2, 2, [unit(2, 2)]), null)];
    const decls = [header({ status: 'deleted', segments: [{ start: 0, end: 2 }] })];
    expect(headerAnchorRow(decls, rowsR, rr, new Set())).toEqual({ decl: decls[0], rowIndex: 1 });
  });

  it('skips a row a section already anchors, falling to a later changed row, else nothing', () => {
    const rowsM = rows('.mm');
    const decls = [header({ segments: [{ start: 0, end: 3 }] })];
    expect(headerAnchorRow(decls, rowsM, renderedRows.slice(0, 3), new Set([1]))).toEqual({ decl: decls[0], rowIndex: 2 });
    expect(headerAnchorRow(decls, rowsM, renderedRows.slice(0, 3), new Set([1, 2]))).toBeNull();
  });

  it('anchors on a row whose BASE unit is the changed one even when the head line has no unit (#650 review a1)', () => {
    // base `a\nb` (one paragraph, lines 1-2) -> head `a` / blank / `b'`.
    // R0 = [base 1-2 | head 1-1], R1 = [- | head 3-3]. Raw: line 1 context,
    // modified (b2 <-> blank h2), added h3.
    const rr = [
      row(htmlBlock(1, 2, [unit(1, 2)]), htmlBlock(1, 1, [unit(1, 1)])),
      row(null, htmlBlock(3, 3, [unit(3, 3)])),
    ];
    const dr: DiffRow[] = [
      { kind: 'context', left: { number: 1, text: 'a' }, right: { number: 1, text: 'a' } },
      { kind: 'modified', left: { number: 2, text: 'b' }, right: { number: 2, text: '' } },
      { kind: 'added', left: null, right: { number: 3, text: "b'" } },
    ] as DiffRow[];
    const decls = [header({ segments: [{ start: 0, end: 3 }] })];
    expect(headerAnchorRow(decls, dr, rr, new Set())).toEqual({ decl: decls[0], rowIndex: 0 });
  });

  it('moves on from a changed raw row that resolves to no unit (blank line / table delimiter)', () => {
    const dr = rows('.mm'); // line 2 has no unit on either side
    const rr = [same(1), row(null, htmlBlock(3, 3, [unit(3, 3)]))];
    const decls = [header({ segments: [{ start: 0, end: 3 }] })];
    expect(headerAnchorRow(decls, dr, rr, new Set())).toEqual({ decl: decls[0], rowIndex: 1 });
    expect(headerAnchorRow(decls, rows('.m.'), [same(1), same(3)], new Set())).toBeNull();
  });

  it('counts a whitespace-only change, and ignores changed rows outside the header segments', () => {
    const dr = rows('.w.m');
    const rr = [same(1), same(2), same(3), same(4)];
    const decls = [header({ segments: [{ start: 0, end: 3 }] })];
    expect(headerAnchorRow(decls, dr, rr, new Set())).toEqual({ decl: decls[0], rowIndex: 1 });
    const only = [header({ segments: [{ start: 2, end: 3 }] })];
    expect(headerAnchorRow(only, dr, rr, new Set())).toBeNull();
  });

  it('#650 scenario: two deleted sections replaced by a list; the header lands on the list row, sections keep theirs', () => {
    const ln = (n: number, text = '') => ({ number: n, text });
    const ctx = (b: number, h: number): DiffRow => ({ kind: 'context', left: ln(b), right: ln(h) }) as DiffRow;
    const add = (h: number): DiffRow => ({ kind: 'added', left: null, right: ln(h) }) as DiffRow;
    const rem = (b: number): DiffRow => ({ kind: 'removed', left: ln(b), right: null }) as DiffRow;
    const dr = [
      ctx(1, 1), ctx(2, 2), ctx(3, 3), ctx(4, 4), // 0-3 front matter
      add(5), add(6), // 4-5 the new list
      rem(5), rem(6), rem(7), rem(8), // 6-9 The name
      ctx(9, 7), // 10 blank, owned by the header
      rem(10), rem(11), rem(12), rem(13), // 11-14 The logo
      ctx(14, 8), // 15 Usage
    ];
    const rr = [
      row(htmlBlock(1, 1, [unit(1)]), htmlBlock(1, 1, [unit(1)])), // R0 p
      row(htmlBlock(3, 3, [unit(3)]), htmlBlock(3, 3, [unit(3)])), // R1 intro
      row(null, htmlBlock(5, 6, [unit(5), unit(6)])), // R2 list (added)
      row(htmlBlock(5, 5, [unit(5)]), null), // R3 The name
      row(htmlBlock(7, 8, [unit(7, 8)]), null), // R4 text
      row(htmlBlock(10, 10, [unit(10)]), null), // R5 The logo
      row(htmlBlock(12, 12, [unit(12)]), null), // R6 text
      row(htmlBlock(14, 14, [unit(14)]), htmlBlock(8, 8, [unit(8)])), // R7 Usage
    ];
    const decls = [
      header({ segments: [{ start: 0, end: 6 }, { start: 10, end: 11 }] }),
      decl({ key: 'h2:the-name', status: 'deleted', segments: [{ start: 6, end: 10 }] }),
      decl({ key: 'h2:the-logo', status: 'deleted', segments: [{ start: 11, end: 15 }] }),
      decl({ key: 'h2:usage', status: 'unchanged', segments: [{ start: 15, end: 16 }] }),
    ];
    const { anchors, orphans } = declAnchorRows(decls, dr, rr);
    expect(anchors.map((a) => [a.decl.key, a.rowIndex])).toEqual([['h2:the-name', 3], ['h2:the-logo', 5], ['h2:usage', 7]]);
    expect(orphans).toEqual([]);
    expect(declRanges(anchors, rr.length).map((r) => [r.start, r.end])).toEqual([[3, 5], [5, 7], [7, 8]]);
    expect(headerAnchorRow(decls, dr, rr, new Set(anchors.map((a) => a.rowIndex)))).toEqual({ decl: decls[0], rowIndex: 2 });
  });

  it('is not part of declAnchorRows / declRanges (those stay section-only)', () => {
    const decls = [header({ collapsed: true }), section];
    const { anchors, orphans } = declAnchorRows(decls, diffRows, renderedRows);
    expect(anchors.map((a) => a.decl.key)).toEqual(['h1:a']);
    expect(orphans).toEqual([]);
    expect(declRanges(anchors, renderedRows.length).map((r) => r.start)).toEqual([3]);
  });

  describe('fold range (#1044)', () => {
    const rangesOf = (decls: DeclEntry[], dr = diffRows, rr = renderedRows) =>
      renderedDeclLayout(decls, dr, rr).ranges.map((r) => [r.decl.key, r.start, r.end]);

    it('runs from row 0 to the first section anchor, then the sections follow', () => {
      const layout = renderedDeclLayout([header(), section], diffRows, renderedRows);
      expect(layout.headerFoldable).toBe(true);
      expect(layout.headerAnchor?.rowIndex).toBe(2);
      expect(layout.anchors.map((a) => a.rowIndex)).toEqual([3]);
      expect(rangesOf([header(), section])).toEqual([['header', 0, 3], ['h1:a', 3, 4]]);
    });

    it('runs to the end of the file when there is no section', () => {
      expect(rangesOf([header()])).toEqual([['header', 0, 4]]);
    });

    it('has no range for an unchanged header (no anchor row)', () => {
      const layout = renderedDeclLayout([header({ status: 'unchanged' }), section], diffRows, renderedRows);
      expect(layout.headerAnchor).toBeNull();
      expect(layout.headerFoldable).toBe(false);
      expect(layout.ranges.map((r) => r.decl.key)).toEqual(['h1:a']);
    });

    it('has no range when the anchor row is after the first section anchor, but keeps headerAnchor', () => {
      // section heading is row 1; the header's only change is row 2.
      const rr = [same(1), same(2), same(3)];
      const sec = decl({ key: 'h1:a', segments: [{ start: 1, end: 2 }], status: 'unchanged' });
      const layout = renderedDeclLayout([header({ segments: [{ start: 2, end: 3 }] }), sec], rows('..m'), rr);
      expect(layout.headerAnchor?.rowIndex).toBe(2);
      expect(layout.headerFoldable).toBe(false);
      expect(layout.ranges.map((r) => [r.decl.key, r.start, r.end])).toEqual([['h1:a', 1, 3]]);
    });

    it('skips the section anchor row: the next changed row wins, and being after the section it is not foldable', () => {
      const rr = [same(1), same(2), same(3), same(4)];
      const sec = decl({ key: 'h1:a', segments: [{ start: 1, end: 2 }], status: 'unchanged' });
      const layout = renderedDeclLayout([header({ segments: [{ start: 0, end: 4 }] }), sec], rows('.mm.'), rr);
      expect(layout.anchors.map((x) => x.rowIndex)).toEqual([1]);
      expect(layout.headerAnchor?.rowIndex).toBe(2);
      expect(layout.headerFoldable).toBe(false);
      expect(layout.ranges.map((r) => r.decl.key)).toEqual(['h1:a']);
    });

    it('has no anchor and no range when the only changed row is the section anchor row', () => {
      const rr = [same(1), same(2), same(3), same(4)];
      const sec = decl({ key: 'h1:a', segments: [{ start: 1, end: 2 }], status: 'unchanged' });
      const layout = renderedDeclLayout([header({ segments: [{ start: 0, end: 4 }] }), sec], rows('.m..'), rr);
      expect(layout.headerAnchor).toBeNull();
      expect(layout.headerFoldable).toBe(false);
      expect(layout.ranges.map((r) => r.decl.key)).toEqual(['h1:a']);
    });

    it('coveringDeclAtRenderedRow needs mermaid-collapsed rows: only the fence line changed', () => {
      // Lines 1-4: fence, two content lines, closing fence. Only line 1 changed.
      const rr = [row(mermaidBlock(1, 2), mermaidBlock(1, 2))];
      const decls = [header({ segments: [{ start: 0, end: 4 }] })];
      const dr = rows('m...');
      expect(coveringDeclAtRenderedRow(decls, dr, rr, 0)).toBeNull();
      expect(coveringDeclAtRenderedRow(decls, dr, collapseMermaidRows(rr), 0)?.key).toBe('header');
    });

    it('has no header range or anchor when the file has no header decl', () => {
      const layout = renderedDeclLayout([section], diffRows, renderedRows);
      expect(layout.headerAnchor).toBeNull();
      expect(layout.headerFoldable).toBe(false);
      expect(layout.ranges.map((r) => r.decl.key)).toEqual(['h1:a']);
    });

    it('renderedRowFoldedOrHidden: true inside a collapsed header range, not past it', () => {
      const decls = [header({ collapsed: true }), section];
      for (let i = 0; i < 3; i++) expect(renderedRowFoldedOrHidden(decls, diffRows, renderedRows, false, i)).toBe(true);
      expect(renderedRowFoldedOrHidden(decls, diffRows, renderedRows, false, 3)).toBe(false);
    });

    it('renderedRowFoldedOrHidden: true under hideViewed for a viewed header', () => {
      const decls = [header({ viewed: true }), section];
      expect(renderedRowFoldedOrHidden(decls, diffRows, renderedRows, true, 0)).toBe(true);
      expect(renderedRowFoldedOrHidden(decls, diffRows, renderedRows, false, 0)).toBe(false);
    });

    it('renderedRowFoldedOrHidden: false for an unchanged header or one without a range', () => {
      const unchanged = [header({ status: 'unchanged', collapsed: true, viewed: true }), section];
      for (let i = 0; i < 3; i++) expect(renderedRowFoldedOrHidden(unchanged, diffRows, renderedRows, true, i)).toBe(false);
      const rr = [same(1), same(2), same(3)];
      const sec = decl({ key: 'h1:a', segments: [{ start: 1, end: 2 }], status: 'unchanged' });
      const late = [header({ segments: [{ start: 2, end: 3 }], collapsed: true }), sec];
      expect(renderedRowFoldedOrHidden(late, rows('..m'), rr, false, 0)).toBe(false);
    });

    it('coveringDeclAtRenderedRow: the header for a preamble row, null when it has no range', () => {
      const decls = [header(), section];
      expect(coveringDeclAtRenderedRow(decls, diffRows, renderedRows, 1)?.key).toBe('header');
      expect(coveringDeclAtRenderedRow(decls, diffRows, renderedRows, 3)?.key).toBe('h1:a');
      expect(coveringDeclAtRenderedRow([header({ status: 'unchanged' }), section], diffRows, renderedRows, 1)).toBeNull();
    });

    it('buildRenderedDisplayItems: a folded header range becomes a declFolded at key 0', () => {
      const layout = renderedDeclLayout([header({ collapsed: true }), section], diffRows, renderedRows);
      const rangeByRow: (DeclRange | undefined)[] = new Array(renderedRows.length);
      for (const r of layout.ranges) for (let i = r.start; i < r.end; i++) rangeByRow[i] = r;
      const items = buildRenderedDisplayItems(renderedRows, new Set(), rangeByRow, new Map(), false);
      expect(items[0]).toMatchObject({ type: 'declFolded', key: 0, hiddenCount: 3 });
      expect((items[0] as { decl: DeclEntry }).decl.key).toBe('header');
    });
  });
});

// docs/design.md §20 "検索" "着地": the covering-declaration
// lookup a search landing puts the cursor on.
describe('coveringDeclAtRenderedRow', () => {
  // row0: preamble — row1: the "Section" heading — row2: its own body row.
  const diffRows = rows('..r');
  const renderedRows = [
    row(htmlBlock(1, 1, [unit(1, 1)]), htmlBlock(1, 1, [unit(1, 1)])),
    row(htmlBlock(2, 2, [unit(2, 2)]), htmlBlock(2, 2, [unit(2, 2)])), // the heading
    row(htmlBlock(3, 3, [unit(3, 3)]), null), // its own body row
  ];
  const decls = [decl({ key: 'h1:section', status: 'modified', segments: [{ start: 1, end: 3 }] })];

  it('is null for the preamble, before any heading', () => {
    expect(coveringDeclAtRenderedRow(decls, diffRows, renderedRows, 0)).toBeNull();
  });

  it('is the section for its own heading row and every row of its body', () => {
    expect(coveringDeclAtRenderedRow(decls, diffRows, renderedRows, 1)).toEqual(decls[0]);
    expect(coveringDeclAtRenderedRow(decls, diffRows, renderedRows, 2)).toEqual(decls[0]);
  });

  it('is null when there are no decls at all', () => {
    expect(coveringDeclAtRenderedRow(null, diffRows, renderedRows, 1)).toBeNull();
  });
});

describe('shouldCloseEmptyPopover (Issue #347)', () => {
  const base = { manualOpen: true, forced: false, hasContent: false, suggestionMutating: false };

  it('closes a manual popover with nothing left in it', () => {
    expect(shouldCloseEmptyPopover(base)).toBe(true);
  });

  it('keeps it while a thread or suggestion is there, or when nothing is open', () => {
    expect(shouldCloseEmptyPopover({ ...base, hasContent: true })).toBe(false);
    expect(shouldCloseEmptyPopover({ ...base, manualOpen: false })).toBe(false);
  });

  it('keeps a forced popover (it holds an editor)', () => {
    expect(shouldCloseEmptyPopover({ ...base, forced: true })).toBe(false);
  });

  it('does not judge while a suggestion mutation is in flight (Accept: the suggestion is gone before its new thread arrives)', () => {
    expect(shouldCloseEmptyPopover({ ...base, suggestionMutating: true })).toBe(false);
  });
});

describe('computeRenderedRangeLines (#651)', () => {
  const stubRow = {} as RenderedRow;
  const r = (i: number): RenderedDisplayItem => ({ type: 'row', row: stubRow, key: i });
  const run = (from: number, len: number): RenderedDisplayItem => ({
    type: 'run',
    rows: Array.from({ length: len }, () => stubRow),
    key: from,
  });
  const folded = (i: number): RenderedDisplayItem => ({ type: 'declFolded', decl: {} as DeclEntry, hiddenCount: 1, key: i });
  const range = (start: number, end: number, status = 'modified') => ({ decl: { kind: 'section', status } as DeclEntry, start, end });
  const lines = (items: RenderedDisplayItem[], ranges: ReturnType<typeof range>[], expanded: number[] = [], readOnly = false) =>
    Object.fromEntries(
      [...computeRenderedRangeLines(items, ranges, new Set(expanded), readOnly)].map(([k, v]) => [k, `${v.top}/${v.bottom}`]),
    );

  it('draws no line for a header range, and leaves a section range unchanged', () => {
    const headerRange = { decl: { kind: 'header' } as DeclEntry, start: 0, end: 3 };
    const sectionRange = { decl: { kind: 'section' } as DeclEntry, start: 3, end: 5 };
    expect(lines([r(0), r(1), r(2)], [headerRange])).toEqual({});
    expect(lines([r(0), r(1), r(2), r(3), r(4)], [headerRange, sectionRange])).toEqual({ 3: 'anchor/flat', 4: 'flat/ball' });
  });

  it('draws a multi-row section anchor -> flat -> ball', () => {
    expect(lines([r(0), r(1), r(2)], [range(0, 3)])).toEqual({ 0: 'anchor/flat', 1: 'flat/flat', 2: 'flat/ball' });
  });

  it('draws nothing for a section whose range is the anchor row alone', () => {
    expect(lines([r(0), r(1)], [range(0, 1), range(1, 2)])).toEqual({});
  });

  it('runs flat through a collapsed run in the middle of a section (#1134)', () => {
    // rows 0, [1..2 collapsed], 3 in one section 0..4
    expect(lines([r(0), run(1, 2), r(3)], [range(0, 4)])).toEqual({
      0: 'anchor/flat',
      1: 'flat/flat',
      3: 'flat/ball',
    });
  });

  it('draws no line for an unchanged section, nor in a read-only diff (#1134)', () => {
    expect(lines([r(0), r(1), r(2)], [range(0, 3, 'unchanged')])).toEqual({});
    expect(lines([r(0), run(1, 1), r(2)], [range(0, 3, 'unchanged')])).toEqual({});
    expect(lines([r(0), r(1), r(2)], [range(0, 3)], [], true)).toEqual({});
    expect(lines([r(0), run(1, 1), r(2)], [range(0, 3)], [], true)).toEqual({});
  });

  it('does not bridge a run that hides one section end and the next section start (#1134)', () => {
    // section A 0..3, section B 3..6; the run covers rows 2..3
    const out = lines([r(0), r(1), run(2, 2), r(4), r(5)], [range(0, 3), range(3, 6)]);
    expect(out).toEqual({ 0: 'anchor/flat', 1: 'flat/ball', 4: 'cap/flat', 5: 'flat/ball' });
    expect(out[2]).toBeUndefined();
  });

  it('ends in a ball before a run that swallows the section end', () => {
    expect(lines([r(0), r(1), run(2, 2)], [range(0, 4)])).toEqual({ 0: 'anchor/flat', 1: 'flat/ball' });
  });

  it('draws nothing for an anchor directly followed by a run swallowing the end', () => {
    expect(lines([r(0), run(1, 2)], [range(0, 3)])).toEqual({});
  });

  it('starts with a cap right after a run that swallows the section start', () => {
    // run 0..2 spans the unchanged section's anchor (row 1); section 1..4
    expect(lines([run(0, 2), r(2), r(3)], [range(1, 4)])).toEqual({ 2: 'cap/flat', 3: 'flat/ball' });
  });

  it('starts flat after a run that does not hold the section start', () => {
    expect(lines([r(0), run(1, 1), r(2), r(3)], [range(0, 4)])).toEqual({
      0: 'anchor/flat',
      1: 'flat/flat',
      2: 'flat/flat',
      3: 'flat/ball',
    });
  });

  it('treats rows of an expanded run as ordinary rows', () => {
    expect(lines([r(0), run(1, 2), r(3)], [range(0, 4)], [1, 2])).toEqual({
      0: 'anchor/flat',
      1: 'flat/flat',
      2: 'flat/flat',
      3: 'flat/ball',
    });
  });

  it('cuts a run that spans a section boundary on each side', () => {
    // section A 0..3, section B 3..6; run covers rows 2..3 (A end and B start)
    expect(lines([r(0), r(1), run(2, 2), r(4), r(5)], [range(0, 3), range(3, 6)])).toEqual({
      0: 'anchor/flat',
      1: 'flat/ball',
      4: 'cap/flat',
      5: 'flat/ball',
    });
  });

  it('cap at the start and ball at the end around one visible row between two runs', () => {
    expect(lines([run(0, 2), r(2), run(3, 2)], [range(1, 5)])).toEqual({ 2: 'cap/ball' });
  });

  it('does not join the lines across a hidden section between two visible ones', () => {
    expect(lines([r(0), r(1), r(4), r(5)], [range(0, 2), range(2, 4), range(4, 6)])).toEqual({
      0: 'anchor/flat',
      1: 'flat/ball',
      4: 'anchor/flat',
      5: 'flat/ball',
    });
  });

  it('treats the anchor row inside an expanded run as the anchor', () => {
    expect(lines([run(0, 3)], [range(1, 3)], [0, 1, 2])).toEqual({ 1: 'anchor/flat', 2: 'flat/ball' });
  });

  it('draws nothing when the whole section sits in one collapsed run', () => {
    expect(lines([r(0), run(1, 3), r(4)], [range(1, 4)])).toEqual({});
  });

  it('draws nothing for the preamble, a declFolded summary or a hidden section', () => {
    // rows 0,1 are preamble (no range); section 2..4 folded; section 4..6 hidden (absent)
    expect(lines([r(0), r(1), folded(2)], [range(2, 4), range(4, 6)])).toEqual({});
  });
});

describe('nearestRenderedRow', () => {
  it('returns null when there are no rows', () => {
    expect(nearestRenderedRow([], 'right', 1)).toBeNull();
  });

  it('picks the row whose block contains the line (a table delimiter row)', () => {
    const renderedRows = [row(null, htmlBlock(1, 1, [unit(1)])), row(null, htmlBlock(3, 5, [unit(3), unit(5)]))];
    expect(nearestRenderedRow(renderedRows, 'right', 4)).toBe(1);
  });

  it('picks the row of a code block for its fence line', () => {
    const renderedRows = [row(null, htmlBlock(1, 1, [unit(1)])), row(null, codeBlock(3, 6, [unit(4), unit(5)]))];
    expect(nearestRenderedRow(renderedRows, 'right', 3)).toBe(1);
    expect(nearestRenderedRow(renderedRows, 'right', 6)).toBe(1);
  });

  it('lands a blank line between blocks on the block before it', () => {
    const renderedRows = [row(null, htmlBlock(1, 2, [unit(1, 2)])), row(null, htmlBlock(4, 5, [unit(4, 5)]))];
    expect(nearestRenderedRow(renderedRows, 'right', 3)).toBe(0);
  });

  it('lands a line after the last block on the last block', () => {
    const renderedRows = [row(null, htmlBlock(1, 2, [unit(1, 2)])), row(null, htmlBlock(4, 5, [unit(4, 5)]))];
    expect(nearestRenderedRow(renderedRows, 'right', 9)).toBe(1);
  });

  it('lands a line before every block on the first block of that side', () => {
    const renderedRows = [row(null, htmlBlock(3, 4, [unit(3, 4)])), row(null, htmlBlock(6, 7, [unit(6, 7)]))];
    expect(nearestRenderedRow(renderedRows, 'right', 1)).toBe(0);
  });

  it('reads the base side from base blocks and the head side from head blocks', () => {
    const renderedRows = [
      row(htmlBlock(1, 2, [unit(1, 2)]), htmlBlock(1, 2, [unit(1, 2)])),
      row(null, htmlBlock(3, 4, [unit(3, 4)])),
      row(htmlBlock(5, 6, [unit(5, 6)]), null),
    ];
    expect(nearestRenderedRow(renderedRows, 'right', 4)).toBe(1);
    expect(nearestRenderedRow(renderedRows, 'left', 4)).toBe(0);
    expect(nearestRenderedRow(renderedRows, 'left', 6)).toBe(2);
  });

  it('falls back to row 0 when the side has no block at all', () => {
    const renderedRows = [row(null, htmlBlock(1, 2, [unit(1, 2)])), row(null, htmlBlock(3, 4, [unit(3, 4)]))];
    expect(nearestRenderedRow(renderedRows, 'left', 3)).toBe(0);
  });
});
