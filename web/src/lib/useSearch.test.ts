import { describe, expect, it } from 'vitest';

import { headLineIndexOfSegments, planSinceViewedGaps } from './sinceViewed';
import type { DeclEntry, DiffRow, QuestionThread, RenderedBlock, RenderedRow, RenderedUnit, SinceViewedResponse, Suggestion, FileThread, LineThread, ThreadComment } from '../api/types';
import { sinceViewedUnitKey, versionedExpandedRows, versionedOpenPopoverKey, versionedRanges } from '../store';
import { cardTabKey, placeQuestions } from './questions';
import { parseRenderedUnitKey, placeRenderedQuestions, placeRenderedSuggestions } from './renderedComments';
import { placeSuggestions } from './suggestions';
import { compileSearch, toCommentSearchMatch, type ExtractHtmlText } from './search';
import {
  buildRawCommentMatches,
  buildRenderedCommentMatches,
  computeRawDisplayedRows,
  computeRenderedDisplayedRows,
  rawAnnotationPinnedRows,
  rawQuestionPinnedRows,
  rawSuggestionPinnedRows,
  sameMatchKey,
  renderedByUnitForLayout,
  renderedQuestionPinnedRows,
  renderedSuggestionPinnedRows,
  renderedThreadUnitKeys,
  commentHiddenByQuestionTab,
  resolveCommentDisplayed,
  sinceViewedActiveRanges,
  type RawDisplayInputs,
  type RenderedDisplayInputs,
  fileNameMatchesFor,
} from './useSearch';

// docs/design.md §20 "検索" "範囲" (2026-09-25 review, #131): "anything not
// currently displayed is skipped" — `computeRawDisplayedRows`/
// `computeRenderedDisplayedRows` are the pure decisions behind
// `useSearch`'s own `isLineDisplayed` (s1/s2, s1/s2/s3), factored out so
// each is testable without mounting the hook (this repo's vitest has no
// component/hook test environment at all — `lib/searchBar.ts`'s own module
// doc). `renderedThreadUnitKeys` is s6's own small building block.

function declEntry(overrides: Partial<DeclEntry> & Pick<DeclEntry, 'key'>): DeclEntry {
  return {
    kind: 'func',
    name: 'Foo',
    status: 'modified',
    segments: [{ start: 0, end: 3 }],
    viewed: false,
    collapsed: false,
    changed_since_viewed: false,
    since_viewed: false,
    name_span: null,
    ...overrides,
  };
}

/** A single line, both sides the same number (a plain `context` row unless
 * `kind` says otherwise). */
function row(n: number, kind: DiffRow['kind'] = 'context'): DiffRow {
  return {
    left: kind === 'added' ? null : { number: n, text: '' },
    right: kind === 'removed' ? null : { number: n, text: '' },
    kind,
  };
}

/** A base raw-mode input set: no declarations, nothing expanded/pinned —
 * every test overrides just the fields it cares about. */
function rawInputs(overrides: Partial<RawDisplayInputs> & Pick<RawDisplayInputs, 'diffRows'>): RawDisplayInputs {
  return {
    decls: [],
    hideViewed: false,
    declFolds: new Map(),
    gapExpanded: [],
    isMarkdown: false,
    threadInlineRows: [],
    ...overrides,
  };
}

describe('computeRawDisplayedRows — s1 (hunk gaps)', () => {
  // row 0: a change; rows 1-25: plain context (25 rows — well past
  // `CONTEXT * 2`, so the middle folds); row 26: a change. Context keeps
  // rows 0-3 and 23-26 visible on their own; rows 4-22 (19 rows) fold into
  // one gap `[4, 23)`.
  const diffRows = [row(1, 'added'), ...Array.from({ length: 25 }, (_, i) => row(i + 2)), row(28, 'removed')];

  it('a row inside an un-expanded gap is NOT displayed', () => {
    const { rows } = computeRawDisplayedRows(rawInputs({ diffRows }));
    expect(rows.has(10)).toBe(false);
    // Sanity: the context/change rows around the gap ARE displayed.
    expect(rows.has(0)).toBe(true);
    expect(rows.has(3)).toBe(true);
    expect(rows.has(23)).toBe(true);
  });

  it('expanding the gap (store.ts gapExpanded) makes its rows displayed — the reattach-on-open transition', () => {
    const { rows: before } = computeRawDisplayedRows(rawInputs({ diffRows }));
    const { rows: after } = computeRawDisplayedRows(rawInputs({ diffRows, gapExpanded: [{ start: 4, end: 23 }] }));
    expect(before.has(10)).toBe(false);
    expect(after.has(10)).toBe(true);
  });

  it('re-collapsing (gapExpanded back to []) makes it undisplayed again — the reattach-on-close transition', () => {
    const { rows: opened } = computeRawDisplayedRows(rawInputs({ diffRows, gapExpanded: [{ start: 4, end: 23 }] }));
    const { rows: closed } = computeRawDisplayedRows(rawInputs({ diffRows }));
    expect(opened.has(10)).toBe(true);
    expect(closed.has(10)).toBe(false);
  });

  it('a row an inline thread is anchored to stays pinned out of the gap, without opening the rest of it', () => {
    // Pinning row 13 splits the one gap into `[4, 13)` and `[14, 23)` —
    // still 9 rows each, well past the fold threshold, so both remain gaps.
    const { rows } = computeRawDisplayedRows(rawInputs({ diffRows, threadInlineRows: [13] }));
    expect(rows.has(13)).toBe(true);
    expect(rows.has(8)).toBe(false);
    expect(rows.has(18)).toBe(false);
  });
});

describe('computeRawDisplayedRows — s2 (folded declarations)', () => {
  // A 4-row unit (its own change row 0 plus 3 lines of body) — folding it
  // replaces all 4 with one summary row.
  const diffRows = [row(1, 'added'), row(2), row(3), row(4)];
  const unit = declEntry({ key: 'func:Foo', segments: [{ start: 0, end: 4 }], collapsed: true });

  it('every row of a folded (server collapsed:true, no override) declaration is NOT displayed', () => {
    const { rows } = computeRawDisplayedRows(rawInputs({ diffRows, decls: [unit] }));
    expect(rows.has(0)).toBe(false);
    expect(rows.has(3)).toBe(false);
  });

  it('a declFolds override unfolding it (against the SAME collapsed:true) makes its rows displayed', () => {
    const declFolds = new Map([['func:Foo', { folded: false, against: true }]]);
    const { rows } = computeRawDisplayedRows(rawInputs({ diffRows, decls: [unit], declFolds }));
    expect(rows.has(0)).toBe(true);
    expect(rows.has(3)).toBe(true);
  });

  it('re-folding it (declFolds back to empty) hides it again', () => {
    const declFolds = new Map([['func:Foo', { folded: false, against: true }]]);
    const { rows: opened } = computeRawDisplayedRows(rawInputs({ diffRows, decls: [unit], declFolds }));
    const { rows: closed } = computeRawDisplayedRows(rawInputs({ diffRows, decls: [unit] }));
    expect(opened.has(1)).toBe(true);
    expect(closed.has(1)).toBe(false);
  });

  it('hideViewed hides a viewed-and-not-changed-since unit regardless of declFolds', () => {
    const viewedUnit = declEntry({ key: 'func:Foo', segments: [{ start: 0, end: 4 }], viewed: true, changed_since_viewed: false });
    const declFolds = new Map([['func:Foo', { folded: false, against: false }]]); // would otherwise unfold it
    const { rows } = computeRawDisplayedRows(rawInputs({ diffRows, decls: [viewedUnit], declFolds, hideViewed: true }));
    expect(rows.has(0)).toBe(false);
  });
});

describe('computeRawDisplayedRows — Markdown anchor pinning', () => {
  it('does not pin a changed declaration’s own anchor row for a Markdown path (unlike Go)', () => {
    // 14 plain rows, no real change at all in this slice — without pinning,
    // row 0 folds into the gap just like any other row here.
    const diffRows = Array.from({ length: 14 }, (_, i) => row(i + 1));
    const unit = declEntry({ key: 'h1:sec', kind: 'section', segments: [{ start: 0, end: 14 }] });
    const { rows: goRows } = computeRawDisplayedRows(rawInputs({ diffRows, decls: [unit], isMarkdown: false }));
    const { rows: mdRows } = computeRawDisplayedRows(rawInputs({ diffRows, decls: [unit], isMarkdown: true }));
    expect(goRows.has(0)).toBe(true); // pinned for Go
    expect(mdRows.has(0)).toBe(false); // NOT pinned for Markdown
  });
});

// Issue #113 s2 (docs/design.md §6 "検索"): "検索対象は今どおり base 差分。
// from viewed の単位の左側の一致は「隠れている行」扱い、右側は対応する row が
// 表示されていれば表示扱い".
describe('computeRawDisplayedRows — Issue #113 sinceViewedActiveRanges', () => {
  it('shows the RIGHT side of a row inside an active range even though it would otherwise fold into a gap', () => {
    // 20 plain rows, no real change anywhere — on their own, rows 4..15
    // would fold into one big gap (well past the fold threshold).
    const diffRows = Array.from({ length: 20 }, (_, i) => row(i + 1));
    const { rows: withoutRange } = computeRawDisplayedRows(rawInputs({ diffRows }));
    expect(withoutRange.has(8)).toBe(false);

    const { rows: withRange } = computeRawDisplayedRows(rawInputs({ diffRows, sinceViewedUnits: [{ rows: [], segments: [{ start: 4, end: 16 }] }] }));
    expect(withRange.has(8)).toBe(true);
  });

  it('hides a row inside an active range that has no right side (a base-only row, or a dropped extra segment)', () => {
    const diffRows = [row(1, 'added'), row(2, 'removed'), row(3, 'added')]; // row 1 is base-only (no `right`)
    const { rows } = computeRawDisplayedRows(rawInputs({ diffRows, sinceViewedUnits: [{ rows: [], segments: [{ start: 0, end: 3 }] }] }));
    expect(rows.has(0)).toBe(true);
    expect(rows.has(1)).toBe(false);
    expect(rows.has(2)).toBe(true);
  });

  it('marks every row of an active range as sinceViewedLeftHidden, regardless of its own right-side visibility', () => {
    const diffRows = [row(1, 'added'), row(2, 'removed'), row(3, 'added')];
    const { sinceViewedLeftHidden } = computeRawDisplayedRows(rawInputs({ diffRows, sinceViewedUnits: [{ rows: [], segments: [{ start: 0, end: 3 }] }] }));
    expect([...sinceViewedLeftHidden].sort()).toEqual([0, 1, 2]);
  });

  it('sinceViewedLeftHidden is empty when there are no active ranges (every caller before Issue #113)', () => {
    const diffRows = Array.from({ length: 5 }, (_, i) => row(i + 1));
    const { sinceViewedLeftHidden } = computeRawDisplayedRows(rawInputs({ diffRows }));
    expect(sinceViewedLeftHidden.size).toBe(0);
  });
});

// Issue #1200 (docs/design.md §6 "検索"): a right-side row folded into a
// since-viewed gap is not displayed.
describe('computeRawDisplayedRows — since-viewed gaps (Issue #1200)', () => {
  const diffRows = Array.from({ length: 30 }, (_, i) => row(i + 1));
  const svRows: DiffRow[] = diffRows.map((r, i) => ({ ...r, kind: i === 15 ? 'added' : 'context' }));
  const units = [{ rows: svRows, segments: [{ start: 0, end: 30 }] }];
  const base = { diffRows, sinceViewedUnits: units };

  it('does not display right-side rows a since-viewed gap folds, and does display the rest', () => {
    const { rows } = computeRawDisplayedRows(rawInputs(base));
    expect(rows.has(5)).toBe(false);
    expect(rows.has(25)).toBe(false);
    for (let i = 12; i <= 18; i++) expect(rows.has(i)).toBe(true);
  });

  it('displays a folded row again when its range is expanded or a thread is on it', () => {
    expect(computeRawDisplayedRows(rawInputs({ ...base, gapExpanded: [{ start: 4, end: 8 }] })).rows.has(5)).toBe(true);
    expect(computeRawDisplayedRows(rawInputs({ ...base, sinceViewedPinnedRows: new Set([5]) })).rows.has(5)).toBe(true);
  });

  it('a row with only a base-side thread is not pinned (it is not in sinceViewedPinnedRows) and stays folded', () => {
    const { rows } = computeRawDisplayedRows(rawInputs({ ...base, threadInlineRows: [5] }));
    expect(rows.has(5)).toBe(false);
  });

  it('keeps the row a leftover item hangs on displayed', () => {
    // The only change is at the very end, so row 11 is far from it: only the
    // leftover-anchor pin keeps it (no since-viewed row for row 12).
    const farChange = diffRows.filter((_, i) => i !== 12).map((r, k, all) => ({ ...r, kind: k === all.length - 1 ? ('added' as const) : ('context' as const) }));
    const pinned = new Set([12]);
    const run = (sinceViewedPinnedRows: Set<number>) =>
      computeRawDisplayedRows(
        rawInputs({ diffRows, sinceViewedUnits: [{ rows: farChange, segments: [{ start: 0, end: 30 }] }], sinceViewedPinnedRows }),
      ).rows;
    expect(run(pinned).has(11)).toBe(true);
    expect(run(new Set()).has(11)).toBe(false);
  });

  it('works the same for the whole-file unit of a file without declaration units (Issue #1510)', () => {
    // `decls: []` (no declaration units at all): the unit covers all 30 rows and its gaps fold the same rows.
    const { rows, sinceViewedLeftHidden } = computeRawDisplayedRows(rawInputs({ ...base, decls: [] }));
    expect(rows.has(5)).toBe(false);
    expect(rows.has(25)).toBe(false);
    for (let i = 12; i <= 18; i++) expect(rows.has(i)).toBe(true);
    expect(sinceViewedLeftHidden.size).toBe(30);
    // Exactly the rows the since-viewed gaps hide (what the gap's match count covers) are not displayed.
    const byHeadLine = headLineIndexOfSegments(diffRows, [{ start: 0, end: 30 }]);
    const hidden = planSinceViewedGaps(svRows, byHeadLine, new Set(), []).flatMap((p) => p.rows);
    expect(hidden.length).toBeGreaterThan(0);
    expect(diffRows.map((_, i) => i).filter((i) => !rows.has(i))).toEqual(hidden.sort((a, b) => a - b));
  });

  it('keeps the old behavior (every right-side row shows) for a unit with no since-viewed rows', () => {
    const { rows } = computeRawDisplayedRows(rawInputs({ diffRows, sinceViewedUnits: [{ rows: [], segments: [{ start: 0, end: 30 }] }] }));
    expect(rows.has(5)).toBe(true);
  });
});

function sinceViewedResponse(keys: string[]): SinceViewedResponse {
  return { head_sha: 'deadbeef', decls: keys.map((key) => ({ key, rows: [], base_changed_lines: 0 })), file: null };
}

describe('sinceViewedActiveRanges', () => {
  const declFolds = new Map();
  const HEAD = 'deadbeef';

  // `fileDiffHeadSha` defaults to matching `sinceViewedResponse`'s own
  // `head_sha` (`HEAD`); every test below
  // overrides only what it's actually exercising.
  function active(
    decls: DeclEntry[],
    response: SinceViewedResponse | undefined,
    overrides: { fileDiffHeadSha?: string | null; vsBase?: Set<string> } = {},
  ) {
    return sinceViewedActiveRanges(
      decls,
      response,
      overrides.fileDiffHeadSha ?? HEAD,
      overrides.vsBase ?? new Set(),
      'a.go',
      declFolds,
    );
  }

  it('includes a since_viewed unit the response confirms, EVERY segment (review m2)', () => {
    const unit = declEntry({
      key: 'func:Foo',
      since_viewed: true,
      segments: [
        { start: 0, end: 3 },
        { start: 10, end: 12 },
      ],
    });
    const ranges = active([unit], sinceViewedResponse(['func:Foo']));
    expect(ranges).toEqual([
      { start: 0, end: 3 },
      { start: 10, end: 12 },
    ]);
  });

  // Issue #1510: a file without declaration units is one unit over every row of its base diff.
  describe('the whole-file unit (Issue #1510)', () => {
    const svFile = (): SinceViewedResponse => ({ ...sinceViewedResponse([]), file: { rows: [], base_changed_lines: 0 } });
    const fileActive = (
      response: SinceViewedResponse | undefined,
      file: { sinceViewed: boolean; rowCount: number },
      vsBase = new Set<string>(),
    ) => sinceViewedActiveRanges([], response, HEAD, vsBase, 'a.yaml', declFolds, file);

    it('covers rows 0..rowCount when the file is since_viewed and the response carries `file`', () => {
      expect(fileActive(svFile(), { sinceViewed: true, rowCount: 7 })).toEqual([{ start: 0, end: 7 }]);
    });

    it('is absent when the file is not since_viewed, the response has no `file`, or there is no response', () => {
      expect(fileActive(svFile(), { sinceViewed: false, rowCount: 7 })).toEqual([]);
      expect(fileActive(sinceViewedResponse([]), { sinceViewed: true, rowCount: 7 })).toEqual([]);
      expect(fileActive(undefined, { sinceViewed: true, rowCount: 7 })).toEqual([]);
    });

    it('is absent when toggled to from base (path + ""), or for a stale head', () => {
      expect(fileActive(svFile(), { sinceViewed: true, rowCount: 7 }, new Set([sinceViewedUnitKey('a.yaml', '')]))).toEqual([]);
      expect(fileActive({ ...svFile(), head_sha: 'old' }, { sinceViewed: true, rowCount: 7 })).toEqual([]);
    });
  });

  it('excludes a unit whose since_viewed is false', () => {
    const unit = declEntry({ key: 'func:Foo', since_viewed: false });
    expect(active([unit], sinceViewedResponse(['func:Foo']))).toEqual([]);
  });

  it('excludes a unit not confirmed by the response, even if since_viewed is true', () => {
    const unit = declEntry({ key: 'func:Foo', since_viewed: true });
    expect(active([unit], sinceViewedResponse(['func:Other']))).toEqual([]);
  });

  it('excludes every unit when there is no response at all (not yet fetched, or failed)', () => {
    const unit = declEntry({ key: 'func:Foo', since_viewed: true });
    expect(active([unit], undefined)).toEqual([]);
  });

  it('excludes a unit toggled to from base', () => {
    const unit = declEntry({ key: 'func:Foo', since_viewed: true });
    const vsBase = new Set([sinceViewedUnitKey('a.go', 'func:Foo')]);
    expect(active([unit], sinceViewedResponse(['func:Foo']), { vsBase })).toEqual([]);
  });

  it('excludes a FOLDED unit (its own folded row already hides its range some other way)', () => {
    const unit = declEntry({ key: 'func:Foo', since_viewed: true, collapsed: true });
    const folds = new Map([['func:Foo', { folded: true, against: true }]]);
    expect(
      sinceViewedActiveRanges([unit], sinceViewedResponse(['func:Foo']), HEAD, new Set(), 'a.go', folds),
    ).toEqual([]);
  });

  // Review m5 (docs/design.md §6 "検索"): a stale response left over from
  // before a push (its own `head_sha` doesn't match the file diff's).
  it('excludes every unit when the response head_sha does not match the file diff', () => {
    const unit = declEntry({ key: 'func:Foo', since_viewed: true });
    expect(active([unit], sinceViewedResponse(['func:Foo']), { fileDiffHeadSha: 'a-different-sha' })).toEqual([]);
  });

});

function htmlBlock(line: number): RenderedBlock {
  return { type: 'html', html: '<p></p>', start_line: line, end_line: line, units: [{ start_line: line, end_line: line }] };
}

function renderedRow(n: number, status: RenderedRow['status'] = 'unchanged'): RenderedRow {
  return { base: htmlBlock(n), head: htmlBlock(n), status, added: 0, removed: 0 };
}

function renderedInputs(
  overrides: Partial<RenderedDisplayInputs> & Pick<RenderedDisplayInputs, 'renderedRows'>,
): RenderedDisplayInputs {
  return {
    diffRows: [],
    decls: [],
    hideViewed: false,
    declFolds: new Map(),
    expandedRows: new Set(),
    threadUnitRows: [],
    ...overrides,
  };
}

describe('computeRenderedDisplayedRows — s3 (collapsed runs)', () => {
  // row 0: modified (real change); rows 1-4: unchanged (a run); row 5:
  // modified — the run `[1, 5)` collapses since nothing pins any of it.
  const renderedRows = [renderedRow(1, 'modified'), renderedRow(2), renderedRow(3), renderedRow(4), renderedRow(5), renderedRow(6, 'modified')];

  it('a row inside a collapsed run is NOT displayed', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows }));
    expect(rows.has(2)).toBe(false);
    expect(rows.has(0)).toBe(true); // the real changes on either side always show
    expect(rows.has(5)).toBe(true);
  });

  it('expanding the run (store.ts renderedExpandedRows) makes every row it spans displayed', () => {
    const expandedRows = new Set([1, 2, 3, 4]); // the run's own key..key+rows.length
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, expandedRows }));
    expect(rows.has(2)).toBe(true);
    expect(rows.has(3)).toBe(true);
  });

  it('a partially-expanded run (not EVERY row) still reads as collapsed — isRunExpanded requires all of it', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, expandedRows: new Set([1, 2]) }));
    expect(rows.has(2)).toBe(false);
  });

  it('a row a rendered inline thread’s unit is anchored to stays pinned out of the run', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, threadUnitRows: [2] }));
    expect(rows.has(2)).toBe(true);
    expect(rows.has(3)).toBe(false); // its neighbor still isn't
  });
});

describe('computeRenderedDisplayedRows — s2 (folded sections)', () => {
  const diffRows: DiffRow[] = [row(1), row(2), row(3)];
  // row0: preamble (no section) — row1: the "Section" heading — row2: its body.
  function decls(): DeclEntry[] {
    return [declEntry({ key: 'h1:section', kind: 'section', status: 'modified', segments: [{ start: 1, end: 3 }], collapsed: true })];
  }
  const renderedRows = [renderedRow(1), renderedRow(2, 'modified'), renderedRow(3, 'modified')];

  it('a folded section’s rows are NOT displayed', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows, decls: decls() }));
    expect(rows.has(1)).toBe(false);
    expect(rows.has(2)).toBe(false);
  });

  it('unfolding it via declFolds makes its rows displayed', () => {
    const declFolds = new Map([['h1:section', { folded: false, against: true }]]);
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows, decls: decls(), declFolds }));
    expect(rows.has(1)).toBe(true);
    expect(rows.has(2)).toBe(true);
  });
});

describe('computeRenderedDisplayedRows — a folded preamble (#1044)', () => {
  // row0: a changed front matter block — row1: the heading — row2: its body.
  const diffRows: DiffRow[] = [row(1, 'modified'), row(2), row(3)];
  const renderedRows = [renderedRow(1, 'modified'), renderedRow(2), renderedRow(3)];
  const decls = (collapsed: boolean): DeclEntry[] => [
    declEntry({ key: 'header', kind: 'header', status: 'modified', segments: [{ start: 0, end: 1 }], collapsed }),
    declEntry({ key: 'h1:section', kind: 'section', status: 'unchanged', segments: [{ start: 1, end: 3 }] }),
  ];

  it('a folded header range is NOT displayed', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows, decls: decls(true) }));
    expect(rows.has(0)).toBe(false);
  });

  it('an expanded header range stays displayed', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows, decls: decls(false) }));
    expect(rows.has(0)).toBe(true);
  });
});

// m1 review fix (2026-09-26): `RenderedDiff.tsx`'s own `pinnedRowIndices`
// also pins a CHANGED decl's own anchor row regardless of that row's own
// `status` — a section can be `modified` (something in its body changed)
// even while its HEADING row itself is `unchanged`. Missing that pin let
// such a heading, sitting alone among other unchanged/unpinned rows, read
// as "inside a run" and silently drop out of both the column and the count.
describe('computeRenderedDisplayedRows — m1 (changed section, unchanged heading row)', () => {
  // row0: preamble (unchanged, uncovered by any section — a run candidate of
  // its own). row1: the "Section" heading — its OWN row is unchanged, but
  // the decl itself is `modified` because row2 (its body) changed. Without
  // pinning, rows 0-1 (both unchanged, both unpinned) would merge into one
  // run, burying the heading.
  const diffRows: DiffRow[] = [row(1), row(2), row(3)];
  const decls = [declEntry({ key: 'h1:section', kind: 'section', status: 'modified', segments: [{ start: 1, end: 3 }] })];
  const renderedRows = [renderedRow(1), renderedRow(2), renderedRow(3, 'modified')];

  it('pins the changed section’s own heading row even though the row itself is unchanged', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows, decls }));
    expect(rows.has(1)).toBe(true); // the heading — must NOT be swallowed by a run
    expect(rows.has(2)).toBe(true); // the real change, always shown on its own
  });

  it('does NOT pin the preamble row above it — that one still folds into its own run', () => {
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows, decls }));
    expect(rows.has(0)).toBe(false);
  });

  it('an UNCHANGED section’s own heading is not pinned this way (only a changed one is)', () => {
    const unchangedDecls = [declEntry({ key: 'h1:section', kind: 'section', status: 'unchanged', segments: [{ start: 1, end: 3 }] })];
    const unchangedRenderedRows = [renderedRow(1), renderedRow(2), renderedRow(3)];
    const rows = computeRenderedDisplayedRows(renderedInputs({ renderedRows: unchangedRenderedRows, diffRows, decls: unchangedDecls }));
    expect(rows.has(1)).toBe(false);
  });
});

// b3 REWORK (2026-09-26 review, #131): `gapExpanded`/`renderedExpandedRows`/
// `renderedOpenPopover` no longer get eagerly CLEARED when a push moves a
// file's rows out from under them (the earlier `changedRowIndexedPaths`,
// itself a fix for an even earlier unconditional-clear version, still had
// its own races — see `store.ts`'s own doc on `gapExpanded`). Instead every
// entry is stamped with a `version` (the file's own `FileDiff.head_sha`),
// and `useSearch`'s own navigability computation resolves each one through
// `store.ts`'s `versionedRanges`/`versionedExpandedRows`/
// `versionedOpenPopoverKey` before ever handing it to
// `computeRawDisplayedRows`/`computeRenderedDisplayedRows`/
// `resolveCommentDisplayed` — these tests exercise that same resolve-then-
// compute path (this repo's vitest has no hook test environment to mount
// `useSearch` itself in — this file's own top doc comment).
describe('navigability under a version mismatch (b3 rework)', () => {
  it('s1: a gap entry recorded against a stale version resolves to unexpanded, not the old ranges', () => {
    const diffRows = [row(1, 'added'), ...Array.from({ length: 25 }, (_, i) => row(i + 2)), row(28, 'removed')];
    const entry = { version: 'v1', ranges: [{ start: 4, end: 23 }] };
    // A push moved this file's own `FileDiff.head_sha` on to 'v2' — the
    // entry recorded against 'v1' must not be replayed against the NEW rows.
    const { rows: stale } = computeRawDisplayedRows(rawInputs({ diffRows, gapExpanded: versionedRanges(entry, 'v2') }));
    expect(stale.has(10)).toBe(false);
    // The same entry, read back against the version it was ACTUALLY recorded
    // against, still opens the gap normally.
    const { rows: current } = computeRawDisplayedRows(rawInputs({ diffRows, gapExpanded: versionedRanges(entry, 'v1') }));
    expect(current.has(10)).toBe(true);
  });

  it('s3: a run entry recorded against a stale version resolves to collapsed, not the old expanded rows', () => {
    const renderedRows = [renderedRow(1, 'modified'), renderedRow(2), renderedRow(3), renderedRow(4), renderedRow(5), renderedRow(6, 'modified')];
    const entry = { version: 'v1', rows: new Set([1, 2, 3, 4]) };
    const stale = computeRenderedDisplayedRows(renderedInputs({ renderedRows, expandedRows: versionedExpandedRows(entry, 'v2') }));
    expect(stale.has(2)).toBe(false);
    const current = computeRenderedDisplayedRows(renderedInputs({ renderedRows, expandedRows: versionedExpandedRows(entry, 'v1') }));
    expect(current.has(2)).toBe(true);
  });

  it('s6: a MANUAL popover entry recorded against a stale version resolves to null — the comment reads as not displayed', () => {
    const t = thread({ id: 't1', resolved: false });
    const renderedInline = toCommentSearchMatch('a.md', 'rendered', 3, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const entry = { version: 'v1', key: '0:right:0' };
    // Stale: the file moved on to 'v2' — `versionedOpenPopoverKey` returns
    // null instead of the (now meaningless) old unit key.
    expect(resolveCommentDisplayed(renderedInline, t, new Map(), new Map(), true, versionedOpenPopoverKey(entry, 'v2'), '0:right:0', new Map())).toBe(
      false,
    );
    // Current: the version still matches — the popover really is the one open.
    expect(resolveCommentDisplayed(renderedInline, t, new Map(), new Map(), true, versionedOpenPopoverKey(entry, 'v1'), '0:right:0', new Map())).toBe(
      true,
    );
  });
});

describe('renderedThreadUnitKeys', () => {
  it('maps each thread id to the unit key it was placed under', () => {
    const t1 = { id: 'PRRT_1' } as LineThread;
    const t2 = { id: 'PRRT_2' } as LineThread;
    const byUnit = new Map([
      ['0:right:0', [t1, t2]],
      ['3:left:1', [] as LineThread[]],
    ]);
    const keys = renderedThreadUnitKeys(byUnit);
    expect(keys.get('PRRT_1')).toBe('0:right:0');
    expect(keys.get('PRRT_2')).toBe('0:right:0');
    expect(keys.has('PRRT_3')).toBe(false);
  });
});

// docs/design.md §20 "検索" 段階 2a "b1"/"b2": `buildRawCommentMatches`/
// `buildRenderedCommentMatches` are the ONE place `useSearch`'s own column
// loop turns a file's threads into comment matches — factored out (n2,
// 2026-09-25 review) specifically so the placement/ordering decision is
// directly testable, including the m2 regression below.

const stripTags: ExtractHtmlText = (html) => html.replace(/<[^>]+>/g, '');

function compiledOk(query: string) {
  const compiled = compileSearch({ query, caseSensitive: false, regex: false });
  if (compiled.type !== 'ok') throw new Error('expected ok');
  return compiled;
}

function threadComment(overrides: Partial<ThreadComment> = {}): ThreadComment {
  return {
    id: 'PRRC_1',
    author: { login: 'noi', avatar_url: '', bot: false },
    created_at: '2026-09-21T00:00:00Z',
    body: 'needle',
    body_rendered: { segments: [{ type: 'html', html: '<p>needle</p>' }] },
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
    path: 'a.go',
    subject: 'line',
    side: 'right',
    line: 1,
    start_line: null,
    original_line: 1,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [threadComment()],
    ...overrides,
  };
}

function diffRow(kind: DiffRow['kind'], leftNum: number | null, rightNum: number | null): DiffRow {
  return {
    left: leftNum === null ? null : { number: leftNum, text: '' },
    right: rightNum === null ? null : { number: rightNum, text: '' },
    kind,
  };
}

describe('file comments (Issue #801)', () => {
  const fileThread = (overrides: Partial<FileThread> = {}): FileThread => ({
    id: 'PRRT_f',
    path: 'a.go',
    subject: 'file',
    side: null,
    line: null,
    start_line: null,
    original_line: null,
    outdated: false,
    resolved: false,
    resolved_by: null,
    can_resolve: true,
    comments: [threadComment({ id: 'PRRC_f' })],
    ...overrides,
  });

  it('buildRawCommentMatches finds a file thread\'s body at row -1 with location "file", outdated or not', () => {
    const diffRows = [diffRow('context', 1, 1)];
    const { inlineByRow, tail, file } = buildRawCommentMatches(
      'a.go',
      [fileThread(), fileThread({ id: 'PRRT_g', outdated: true, comments: [threadComment({ id: 'PRRC_g' })] })],
      diffRows,
      true,
      compiledOk('needle'),
      stripTags,
    );
    expect(inlineByRow.size).toBe(0);
    expect(tail).toHaveLength(0);
    expect(file.map((m) => (m.kind === 'comment' ? [m.threadId, m.location, m.row] : null))).toEqual([
      ['PRRT_f', 'file', -1],
      ['PRRT_g', 'file', -1],
    ]);
  });

  it('buildRenderedCommentMatches does too, and does not try to place the file thread on a unit', () => {
    const { inlineByRow, tail, file } = buildRenderedCommentMatches('a.md', [fileThread({ path: 'a.md' })], [], [], true, compiledOk('needle'), stripTags);
    expect(inlineByRow.size).toBe(0);
    expect(tail).toHaveLength(0);
    expect(file.map((m) => (m.kind === 'comment' ? m.location : null))).toEqual(['file']);
  });

  it('a file match is displayed unless its card is folded', () => {
    const m = toCommentSearchMatch('a.go', 'raw', -1, 'file', 'PRRT_f', 'PRRC_f', { segment: 0, start: 0, end: 6 });
    const t = fileThread();
    const none = new Map<string, boolean>();
    expect(resolveCommentDisplayed(m, t, none, none, false, undefined, undefined, new Map())).toBe(true);
    expect(resolveCommentDisplayed(m, t, new Map([['PRRT_f', true]]), none, false, undefined, undefined, new Map())).toBe(false);
  });
});

describe('buildRawCommentMatches', () => {
  it('places an inline thread under its own row and a comment match on it', () => {
    const diffRows = [diffRow('context', 1, 1), diffRow('added', null, 2)];
    const t = thread({ side: 'right', line: 2 });
    const { inlineByRow, tail } = buildRawCommentMatches('a.go', [t], diffRows, true, compiledOk('needle'), stripTags);
    expect(tail).toHaveLength(0);
    expect(inlineByRow.get(1)).toEqual([
      { kind: 'comment', path: 'a.go', mode: 'raw', row: 1, location: 'inline', threadId: 'PRRT_1', commentId: 'PRRC_1', segment: 0, start: 0, end: 6 },
    ]);
  });

  it('a thread with the viewer\'s own pending comment, outdated, goes to tail, at the sentinel row (rows.length)', () => {
    const diffRows = [diffRow('context', 1, 1)];
    const t = thread({ outdated: true, line: null, comments: [threadComment({ pending: true, mine: true })] });
    const { inlineByRow, tail } = buildRawCommentMatches('a.go', [t], diffRows, true, compiledOk('needle'), stripTags);
    expect(inlineByRow.size).toBe(0);
    expect(tail).toEqual([
      { kind: 'comment', path: 'a.go', mode: 'raw', row: 1, location: 'tail', threadId: 'PRRT_1', commentId: 'PRRC_1', segment: 0, start: 0, end: 6 },
    ]);
  });

  it('a purely-published outdated thread\'s match is located in the Outdated block, after the tail ones', () => {
    const diffRows = [diffRow('context', 1, 1)];
    const outdated = thread({ id: 'PRRT_o', outdated: true, line: null });
    const tailT = thread({ id: 'PRRT_t', outdated: true, line: null, comments: [threadComment({ id: 'PRRC_t', pending: true, mine: true })] });
    const { tail } = buildRawCommentMatches('a.go', [outdated, tailT], diffRows, true, compiledOk('needle'), stripTags);
    expect(tail.map((m) => (m.kind === 'comment' ? [m.threadId, m.location] : null))).toEqual([
      ['PRRT_t', 'tail'],
      ['PRRT_o', 'outdated'],
    ]);
  });

  it('no threads at all short-circuits to empty results', () => {
    const { inlineByRow, tail } = buildRawCommentMatches('a.go', [], [], true, compiledOk('needle'), stripTags);
    expect(inlineByRow.size).toBe(0);
    expect(tail).toHaveLength(0);
  });
});

describe('buildRenderedCommentMatches', () => {
  /** A 3-content-line mermaid block, `units` per-line (the UNCOLLAPSED shape
   * `sfd.rendered.rows` itself carries straight off `/diffs` — never run
   * through `collapseMermaidRows`) — fence at line 1, content 2-4, closing
   * fence at line 5, matching `renderedComments.test.ts`'s own
   * `mermaidBlock` fixture. */
  function uncollapsedMermaidBlock(): Extract<RenderedBlock, { type: 'code' }> {
    const units: RenderedUnit[] = [
      { start_line: 2, end_line: 2 },
      { start_line: 3, end_line: 3 },
      { start_line: 4, end_line: 4 },
    ];
    return { type: 'code', lang: 'mermaid', text: 'graph TD\n  needle\n  B\n  C', start_line: 1, end_line: 5, first_line: 2, units };
  }

  // m2 (2026-09-25 review): this is the actual regression — searching
  // against `renderedRows` AS-IS (never collapsed) would find NO unit at
  // all for line 1 (the opening fence, not covered by any of the per-line
  // `units` above) and route the thread to `tail`, while `RenderedDiff.tsx`
  // itself always renders from `collapseMermaidRows`'s OWN one
  // fence-to-fence unit and shows the thread INLINE, on the diagram's mark.
  it('a thread anchored on a mermaid FENCE line resolves INLINE, not tail — placement runs on the COLLAPSED rows', () => {
    const diffRows = [1, 2, 3, 4, 5].map((n) => diffRow('context', n, n));
    const renderedRows: RenderedRow[] = [{ base: null, head: uncollapsedMermaidBlock(), status: 'added', added: 5, removed: 0 }];
    const onOpeningFence = thread({ side: 'right', line: 1 }); // the opening fence line — no per-line unit covers it
    const result = buildRenderedCommentMatches('a.md', [onOpeningFence], renderedRows, diffRows, true, compiledOk('needle'), stripTags);
    expect(result.tail).toHaveLength(0);
    expect(result.inlineByRow.get(0)).toHaveLength(1);
    expect(result.inlineByRow.get(0)?.[0]).toMatchObject({ threadId: 'PRRT_1', location: 'inline', row: 0 });
  });

  it('placement uses the SAME collapsed-rows cache across calls — a stable RenderedRow[] identity is not re-collapsed from scratch each time', () => {
    const diffRows = [1, 2, 3, 4, 5].map((n) => diffRow('context', n, n));
    const renderedRows: RenderedRow[] = [{ base: null, head: uncollapsedMermaidBlock(), status: 'added', added: 5, removed: 0 }];
    const t = thread({ side: 'right', line: 5 }); // the closing fence
    const a = buildRenderedCommentMatches('a.md', [t], renderedRows, diffRows, true, compiledOk('needle'), stripTags);
    const b = buildRenderedCommentMatches('a.md', [t], renderedRows, diffRows, true, compiledOk('needle'), stripTags);
    expect(a.inlineByRow.get(0)).toEqual(b.inlineByRow.get(0));
  });

  it('no threads at all short-circuits without even collapsing the rows', () => {
    const renderedRows: RenderedRow[] = [{ base: null, head: uncollapsedMermaidBlock(), status: 'added', added: 5, removed: 0 }];
    const result = buildRenderedCommentMatches('a.md', [], renderedRows, [], true, compiledOk('needle'), stripTags);
    expect(result.inlineByRow.size).toBe(0);
    expect(result.tail).toHaveLength(0);
  });
});

// p5 review fix (2026-09-26, #131): `resolveCommentDisplayed` is
// `isCommentDisplayed`'s own pure decision (docs/design.md §20 "検索" "範囲"
// "s4"/"s5"/"s6"), factored out so each rule is directly testable.
describe('resolveCommentDisplayed', () => {
  function inlineMatch() {
    return toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
  }
  function tailMatch() {
    return toCommentSearchMatch('a.go', 'raw', 99, 'tail', 't1', 'c1', { segment: 0, start: 0, end: 4 });
  }

  it('is false when the thread is not (yet) loaded at all', () => {
    expect(resolveCommentDisplayed(inlineMatch(), undefined, new Map(), new Map(), true, undefined, undefined, new Map())).toBe(false);
  });

  it('s4: a folded card (explicit override) hides an inline comment even though its row is displayed', () => {
    const t = thread({ id: 't1', resolved: false });
    const threadFolds = new Map([['t1', true]]);
    expect(resolveCommentDisplayed(inlineMatch(), t, threadFolds, new Map(), true, undefined, undefined, new Map())).toBe(false);
  });

  it('s4: a RESOLVED thread with no explicit override defaults to folded too', () => {
    const t = thread({ id: 't1', resolved: true });
    expect(resolveCommentDisplayed(inlineMatch(), t, new Map(), new Map(), true, undefined, undefined, new Map())).toBe(false);
  });

  it('s4: an explicit override unfolds a resolved thread', () => {
    const t = thread({ id: 't1', resolved: true });
    const threadFolds = new Map([['t1', false]]);
    expect(resolveCommentDisplayed(inlineMatch(), t, threadFolds, new Map(), true, undefined, undefined, new Map())).toBe(true);
  });

  it('s5: a tail comment is displayed only when the tail block itself is not collapsed — never gated on `lineDisplayed`', () => {
    const t = thread({ id: 't1', resolved: false });
    expect(resolveCommentDisplayed(tailMatch(), t, new Map(), new Map([['a.go', true]]), false, undefined, undefined, new Map())).toBe(false);
    expect(resolveCommentDisplayed(tailMatch(), t, new Map(), new Map([['a.go', false]]), false, undefined, undefined, new Map())).toBe(true);
    expect(resolveCommentDisplayed(tailMatch(), t, new Map(), new Map(), false, undefined, undefined, new Map())).toBe(true); // no entry — defaults to expanded
  });

  it('Issue #42: an Outdated-block comment is displayed only when the block is open (default closed), never gated on `lineDisplayed`', () => {
    const t = thread({ id: 't1', resolved: false });
    const m = toCommentSearchMatch('a.go', 'raw', 99, 'outdated', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const call = (open: Map<string, boolean>) => resolveCommentDisplayed(m, t, new Map(), new Map(), false, undefined, undefined, open);
    expect(call(new Map())).toBe(false);
    expect(call(new Map([['a.go', false]]))).toBe(false);
    expect(call(new Map([['a.go', true]]))).toBe(true);
    // The tail block's own collapse doesn't affect it.
    expect(resolveCommentDisplayed(m, t, new Map(), new Map([['a.go', true]]), false, undefined, undefined, new Map([['a.go', true]]))).toBe(true);
    // A folded (e.g. resolved) card still hides its comments.
    expect(resolveCommentDisplayed(m, thread({ id: 't1', resolved: true }), new Map(), new Map(), false, undefined, undefined, new Map([['a.go', true]]))).toBe(false);
  });

  it('s1/s2/s3: an inline comment whose own row is not currently displayed is skipped', () => {
    const t = thread({ id: 't1', resolved: false });
    expect(resolveCommentDisplayed(inlineMatch(), t, new Map(), new Map(), false, undefined, undefined, new Map())).toBe(false);
    expect(resolveCommentDisplayed(inlineMatch(), t, new Map(), new Map(), true, undefined, undefined, new Map())).toBe(true);
  });

  it('s6: a rendered inline comment additionally needs its own unit’s popover to be the one open', () => {
    const t = thread({ id: 't1', resolved: false });
    const renderedInline = toCommentSearchMatch('a.md', 'rendered', 3, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    // No popover open at all.
    expect(resolveCommentDisplayed(renderedInline, t, new Map(), new Map(), true, undefined, '0:right:0', new Map())).toBe(false);
    // A DIFFERENT unit's popover is open.
    expect(resolveCommentDisplayed(renderedInline, t, new Map(), new Map(), true, '1:right:0', '0:right:0', new Map())).toBe(false);
    // This exact unit's popover is open.
    expect(resolveCommentDisplayed(renderedInline, t, new Map(), new Map(), true, '0:right:0', '0:right:0', new Map())).toBe(true);
  });

  it('s6 does not apply to a RAW inline comment — no popover concept there', () => {
    const t = thread({ id: 't1', resolved: false });
    expect(resolveCommentDisplayed(inlineMatch(), t, new Map(), new Map(), true, undefined, undefined, new Map())).toBe(true);
  });
});

describe('computeRawDisplayedRows — Unified whitespace LEFT matches (Issue #229 review m3)', () => {
  const diffRows = [row(1), row(2, 'whitespace'), row(3, 'modified'), row(4, 'whitespace')];

  it('lists every whitespace row in the Unified layout', () => {
    const { lineLeftHidden, sinceViewedLeftHidden } = computeRawDisplayedRows(rawInputs({ diffRows, unified: true }));
    expect([...lineLeftHidden]).toEqual([1, 3]);
    // Kept apart from the since-viewed set, which also hides LEFT threads.
    expect(sinceViewedLeftHidden.size).toBe(0);
  });

  it('lists nothing in Split', () => {
    expect(computeRawDisplayedRows(rawInputs({ diffRows })).lineLeftHidden.size).toBe(0);
  });
});


describe('renderedByUnitForLayout — Unified re-keying for s6 (Issue #229)', () => {
  const p = (line: number, text: string): RenderedBlock => ({
    type: 'html',
    html: `<p data-sourcepos="${line}:1-${line}:${text.length}">${text}</p>`,
    start_line: line,
    end_line: line,
    units: [{ start_line: line, end_line: line }],
  });
  const rows: RenderedRow[] = [
    // A really-same pair — drawn once (head) in Unified.
    { base: p(1, 'same'), head: p(1, 'same'), status: 'unchanged', added: 0, removed: 0 },
    // Unchanged by `pair_blocks`, yet different (a reference link lost its
    // definition) — both blocks drawn, nothing moves.
    { base: p(3, '<a href="u">x</a>'), head: p(3, '[x]'), status: 'unchanged', added: 0, removed: 0 },
  ];
  const left0 = thread({ id: 'L0', side: 'left' });
  const right0 = thread({ id: 'R0', side: 'right' });
  const left1 = thread({ id: 'L1', side: 'left' });
  const byUnit = new Map([
    ['0:left:0', [left0]],
    ['0:right:0', [right0]],
    ['1:left:0', [left1]],
  ]);

  it('points a drawn-once pair\'s base thread at the head unit in Unified', () => {
    const keys = renderedThreadUnitKeys(renderedByUnitForLayout(byUnit, rows, [], true));
    expect(keys.get('L0')).toBe('0:right:0');
    expect(keys.get('R0')).toBe('0:right:0');
    expect(keys.get('L1')).toBe('1:left:0');
  });

  it('leaves every key alone in Split', () => {
    expect(renderedByUnitForLayout(byUnit, rows, [], false)).toBe(byUnit);
    const keys = renderedThreadUnitKeys(renderedByUnitForLayout(byUnit, rows, [], false));
    expect(keys.get('L0')).toBe('0:left:0');
    expect(keys.get('L1')).toBe('1:left:0');
  });
});

// Issue #347: Claude's suggestions are not searched, but the row a suggestion
// sits on is pinned out of a gap by the renderers (`SplitDiff`'s
// `commentPinnedRows`, `RenderedDiff`'s `pinnedRowIndices`), so the "is this
// row displayed" reproduction pins the same rows.
function suggestion(line: number, side: 'left' | 'right' = 'right'): Suggestion {
  return {
    id: line,
    run_id: 1,
    path: 'a.go',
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

describe('annotation-pinned rows (Issue #427)', () => {
  const diffRows = [row(1, 'added'), ...Array.from({ length: 25 }, (_, i) => row(i + 2)), row(28, 'removed')];
  const annotation = (end_line: number) => ({
    check_run_id: 1,
    check_name: 'lint',
    path: 'a.go',
    start_line: end_line,
    end_line,
    start_column: null,
    end_column: null,
    level: 'warning' as const,
    title: null,
    message: 'm',
    raw_details: null,
  });

  it('pins the row a card sits under, so a row in a gap counts as displayed', () => {
    const pinned = rawAnnotationPinnedRows([annotation(11)], diffRows);
    expect(pinned).toEqual([10]);
    expect(computeRawDisplayedRows(rawInputs({ diffRows })).rows.has(10)).toBe(false);
    expect(computeRawDisplayedRows(rawInputs({ diffRows, threadInlineRows: pinned })).rows.has(10)).toBe(true);
  });

  it('pins nothing without annotations or for a line the diff lacks', () => {
    expect(rawAnnotationPinnedRows([], diffRows)).toEqual([]);
    expect(rawAnnotationPinnedRows([annotation(500)], diffRows)).toEqual([]);
  });
});

describe('suggestion-pinned rows (Issue #347)', () => {
  const diffRows = [row(1, 'added'), ...Array.from({ length: 25 }, (_, i) => row(i + 2)), row(28, 'removed')];

  it('raw: pins exactly the rows the renderer places suggestions on, so a row in a gap counts as displayed', () => {
    const suggestions = [suggestion(11)]; // line 11 = row index 10, inside the folded gap
    const pinned = rawSuggestionPinnedRows(suggestions, diffRows);
    expect(pinned).toEqual([...placeSuggestions(suggestions, diffRows).keys()]);
    expect(pinned).toEqual([10]);
    expect(computeRawDisplayedRows(rawInputs({ diffRows })).rows.has(10)).toBe(false);
    expect(computeRawDisplayedRows(rawInputs({ diffRows, threadInlineRows: pinned })).rows.has(10)).toBe(true);
  });

  it('raw: nothing to pin without suggestions', () => {
    expect(rawSuggestionPinnedRows([], diffRows)).toEqual([]);
  });

  const renderedRows = [renderedRow(1, 'modified'), renderedRow(2), renderedRow(3), renderedRow(4), renderedRow(5), renderedRow(6, 'modified')];
  const rDiffRows = [1, 2, 3, 4, 5, 6].map((n) => row(n));

  it('rendered: pins the unit rows the renderer places suggestions on, only while comments are shown', () => {
    const suggestions = [suggestion(3)];
    const expected = [...placeRenderedSuggestions(suggestions, renderedRows, rDiffRows).keys()].map((k) => parseRenderedUnitKey(k).rowIndex);
    expect(expected).toEqual([2]);
    expect(renderedSuggestionPinnedRows(suggestions, renderedRows, rDiffRows, false, false)).toEqual(expected);
    expect(renderedSuggestionPinnedRows(suggestions, renderedRows, rDiffRows, false, true)).toEqual([]);
    const before = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows: rDiffRows }));
    const after = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows: rDiffRows, threadUnitRows: expected }));
    expect(before.has(2)).toBe(false);
    expect(after.has(2)).toBe(true);
  });
});

describe('question-pinned rows (Issue #774)', () => {
  const diffRows = [row(1, 'added'), ...Array.from({ length: 25 }, (_, i) => row(i + 2)), row(28, 'removed')];
  const question = (line: number): QuestionThread => ({
    id: line,
    path: 'a.go',
    side: 'right',
    line,
    start_line: null,
    head_sha: 'h'.repeat(40),
    merge_base_sha: 'm'.repeat(40),
    is_current: true,
    created_at: '2026-10-14T06:10:00Z',
    turns: [],
  });

  it('raw: pins exactly the rows the renderer places the threads on, so a row in a gap counts as displayed', () => {
    const threads = [question(11)];
    const pinned = rawQuestionPinnedRows(threads, diffRows);
    expect(pinned).toEqual([...placeQuestions(threads, diffRows).keys()]);
    expect(pinned).toEqual([10]);
    expect(computeRawDisplayedRows(rawInputs({ diffRows })).rows.has(10)).toBe(false);
    expect(computeRawDisplayedRows(rawInputs({ diffRows, threadInlineRows: pinned })).rows.has(10)).toBe(true);
  });

  it('raw: nothing to pin without threads', () => {
    expect(rawQuestionPinnedRows([], diffRows)).toEqual([]);
  });

  const renderedRows = [renderedRow(1, 'modified'), renderedRow(2), renderedRow(3), renderedRow(4), renderedRow(5), renderedRow(6, 'modified')];
  const rDiffRows = [1, 2, 3, 4, 5, 6].map((n) => row(n));

  it('rendered: pins the unit rows the renderer places the threads on, only while comments are shown', () => {
    const threads = [question(3)];
    const expected = [...placeRenderedQuestions(threads, renderedRows, rDiffRows).keys()].map((k) => parseRenderedUnitKey(k).rowIndex);
    expect(expected).toEqual([2]);
    expect(renderedQuestionPinnedRows(threads, renderedRows, rDiffRows, false, false)).toEqual(expected);
    expect(renderedQuestionPinnedRows(threads, renderedRows, rDiffRows, false, true)).toEqual([]);
    const after = computeRenderedDisplayedRows(renderedInputs({ renderedRows, diffRows: rDiffRows, threadUnitRows: expected }));
    expect(after.has(2)).toBe(true);
  });
});

describe('sameMatchKey: peek keys (#149 e2)', () => {
  const key = (cardId: string) =>
    ({ kind: 'peek', path: 'a.go', row: 3, depth: 1, cardId, localIndex: 0, side: 'right', start: 0 }) as const;

  it('differs when only the cardId differs, so the reattached key is written back', () => {
    expect(sameMatchKey(key('x'), key('x'))).toBe(true);
    expect(sameMatchKey(key('x'), key('y'))).toBe(false);
  });
});

describe('commentHiddenByQuestionTab (Issue #774)', () => {
  const m = (mode: 'raw' | 'rendered' = 'raw', location: 'inline' | 'tail' | 'outdated' = 'inline') =>
    toCommentSearchMatch('a.go', mode, 3, location, 't1', 'c1', { segment: 0, start: 0, end: 4 });
  const t = thread({ id: 't1', side: 'right', line: 3 });
  const asked = [{ side: 'right' as const, line: 3 }];
  const tabs = (tab: 'comment' | 'question') => ({ [cardTabKey('a.go', 'right', 3)]: { tab, seq: 1 } });

  it('hides the comment when the line has a question and its tab is Questions', () => {
    expect(commentHiddenByQuestionTab(m(), t, asked, tabs('question'))).toBe(true);
    expect(resolveCommentDisplayed(m(), t, new Map(), new Map(), true, undefined, undefined, new Map(), true)).toBe(false);
  });

  it('hides it on a comments-only line only while its Questions draft is open (Issue #1007)', () => {
    expect(commentHiddenByQuestionTab(m(), t, [], tabs('question'), true, 'question')).toBe(true);
    expect(commentHiddenByQuestionTab(m(), t, undefined, tabs('question'), true, 'question')).toBe(true);
    // The same choice with no draft open: the empty Questions side is not drawn, so the comment is.
    expect(commentHiddenByQuestionTab(m(), t, [], tabs('question'), true)).toBe(false);
    expect(commentHiddenByQuestionTab(m(), t, [], tabs('question'), true, 'comment')).toBe(false);
    expect(commentHiddenByQuestionTab(m(), t, [], tabs('comment'), true, 'question')).toBe(false);
    expect(commentHiddenByQuestionTab(m(), t, [], tabs('question'), false, 'question')).toBe(false);
  });


  it('keeps it on the Comments tab, with no question there, on the other side, or for a tail / Rendered match', () => {
    expect(commentHiddenByQuestionTab(m(), t, asked, tabs('comment'))).toBe(false);
    expect(commentHiddenByQuestionTab(m(), t, asked, {})).toBe(false);
    expect(commentHiddenByQuestionTab(m(), t, [], tabs('question'))).toBe(false);
    expect(commentHiddenByQuestionTab(m(), t, [{ side: 'left', line: 3 }], tabs('question'))).toBe(false);
    expect(commentHiddenByQuestionTab(m('raw', 'tail'), t, asked, tabs('question'))).toBe(false);
    expect(commentHiddenByQuestionTab(m('rendered'), t, asked, tabs('question'))).toBe(false);
  });
});

describe('fileNameMatchesFor (reference stability)', () => {
  it('returns the same match objects for the same query, path and header text', () => {
    const compiled = compileSearch({ query: 'a', caseSensitive: false, regex: false });
    if (compiled.type !== 'ok') throw new Error('compile failed');
    const first = fileNameMatchesFor('src/a.go', undefined, compiled);
    expect(first.length).toBeGreaterThan(0);
    expect(fileNameMatchesFor('src/a.go', undefined, compiled)).toBe(first);
    expect(fileNameMatchesFor('src/b.go', undefined, compiled)).not.toBe(first);
  });
});
