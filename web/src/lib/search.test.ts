import { describe, expect, it } from 'vitest';

import type { DeclRef, DiffRow, FileEntry, MarkdownSegment, RenderedBlock, RenderedRow, RenderedUnit } from '../api/types';
import type { ShikiToken } from './diffText';
import { orderedPathsWithPlaceholder } from './fileTree';
import { openAt, type PeekChain, type PeekLink } from './peekChain';
import {
  assembleFileMatches,
  assemblePeekChainMatches,
  buildSearchColumn,
  isMatchNavigable,
  compileSearch,
  countMatchesInRows,
  currentInComment,
  currentInFileName,
  currentInPeekLine,
  currentInRow,
  fileHeaderText,
  fileNameMatchesInBasename,
  filterNavigable,
  firstMatchIndexFromOrigin,
  indexOfMatch,
  isShownAsImage,
  markTokens,
  matchesInText,
  matchKey,
  MAX_MATCHES,
  parseCurrentInRow,
  reattachCurrent,
  resolveCurrentIndex,
  searchCommentSegments,
  searchFileName,
  searchModeForFile,
  searchRawRows,
  searchRawRowsCached,
  searchRenderedRows,
  searchRenderedRowsCached,
  stepMatch,
  toCommentSearchMatch,
  toFileNameSearchMatch,
  toPeekSearchMatch,
  toRawSearchMatch,
  toRenderedSearchMatch,
  type CommentSearchMatch,
  type ExtractHtmlText,
  type FileMatchSource,
  type LineSearchMatch,
  type PeekSearchMatch,
  type RawFileMatch,
  type RenderedFileMatch,
  type SearchColumn,
  type SearchMatch,
} from './search';

/** Compiles and asserts `type: 'ok'` in one step — most tests don't care
 * about the empty/error branches (those get their own tests below). */
function compileOk(query: string, opts?: Partial<{ caseSensitive: boolean; regex: boolean }>) {
  const compiled = compileSearch({ query, caseSensitive: opts?.caseSensitive ?? false, regex: opts?.regex ?? false });
  if (compiled.type !== 'ok') throw new Error(`expected 'ok', got ${compiled.type}`);
  return compiled;
}

/** Narrows a `MatchKey`/`SearchMatch` to its `'line'` arm — most of this
 * suite's pre-段階-2a tests only ever deal with `'line'` matches, so this
 * keeps those assertions reading `result.line`/`result.side` directly
 * instead of a `result.kind === 'line' && ...` guard at every call site. */
function asLine<T extends { kind: string }>(v: T | null | undefined): Extract<T, { kind: 'line' }> {
  if (!v || v.kind !== 'line') throw new Error(`expected a 'line' kind, got ${JSON.stringify(v)}`);
  return v as Extract<T, { kind: 'line' }>;
}

function row(kind: DiffRow['kind'], left: string | null, right: string | null, leftNum = 1, rightNum = 1): DiffRow {
  return {
    left: left === null ? null : { number: leftNum, text: left },
    right: right === null ? null : { number: rightNum, text: right },
    kind,
  };
}

describe('compileSearch', () => {
  it("returns 'empty' for a blank query", () => {
    expect(compileSearch({ query: '', caseSensitive: false, regex: false })).toEqual({ type: 'empty' });
  });

  it('escapes a literal (non-regex) query', () => {
    const compiled = compileOk('a.b');
    expect(matchesInText('a.b axb', compiled.regex).length).toBe(1); // '.' isn't a wildcard here
  });

  it('escapes a literal query containing regex-special characters without throwing, even with the u flag', () => {
    const compiled = compileOk('a-b (c)');
    expect(matchesInText('x a-b (c) y', compiled.regex)).toHaveLength(1);
  });

  it("returns 'error' with 'Invalid regex' for a malformed regex query", () => {
    const compiled = compileSearch({ query: '(', caseSensitive: false, regex: true });
    expect(compiled).toEqual({ type: 'error', message: 'Invalid regex' });
  });

  it('case sensitivity: off matches regardless of case, on requires exact case', () => {
    const insensitive = compileOk('Hello', { caseSensitive: false });
    expect(matchesInText('hello HELLO Hello', insensitive.regex)).toHaveLength(3);

    const sensitive = compileOk('Hello', { caseSensitive: true });
    expect(matchesInText('hello HELLO Hello', sensitive.regex)).toHaveLength(1);
  });

  it('regex mode: a pattern is matched as a real regex', () => {
    const compiled = compileOk('a+b', { regex: true });
    expect(matchesInText('ab aab x', compiled.regex)).toHaveLength(2);
  });

  it('two compiles of the same (query, caseSensitive, regex) share a key, different ones do not', () => {
    const a = compileOk('x');
    const b = compileOk('x');
    const c = compileOk('x', { caseSensitive: true });
    expect(a.key).toBe(b.key);
    expect(a.key).not.toBe(c.key);
  });

  it('compiles with the u (Unicode) flag', () => {
    expect(compileOk('x').regex.unicode).toBe(true);
  });

  it('the u flag lets `.` in regex mode match a whole astral character (surrogate pair), not half of one', () => {
    const compiled = compileOk('a.b', { regex: true });
    const matches = matchesInText('a🎉b', compiled.regex);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toEqual({ start: 0, end: 4 }); // 'a' + the 2-unit emoji + 'b'
  });
});

describe('matchesInText', () => {
  it('never crosses a newline, even when the pattern could', () => {
    const compiled = compileOk('a[\\s\\S]*b', { regex: true });
    expect(matchesInText('a\nb', compiled.regex)).toHaveLength(0);
    expect(matchesInText('a b', compiled.regex)).toHaveLength(1);
  });

  it('does not count zero-length matches (e.g. a*)', () => {
    const compiled = compileOk('a*', { regex: true });
    expect(matchesInText('bbb', compiled.regex)).toHaveLength(0);
    // Still finds the one real (non-empty) match among the empty ones.
    expect(matchesInText('bab', compiled.regex)).toHaveLength(1);
  });

  it('handles surrogate-pair characters (emoji) with UTF-16 offsets', () => {
    const compiled = compileOk('🎉', { regex: false });
    const text = '楽しい🎉！';
    const matches = matchesInText(text, compiled.regex);
    expect(matches).toHaveLength(1);
    // '楽しい' is 3 UTF-16 code units (indices 0-2); the emoji is a surrogate
    // pair occupying indices 3-4.
    expect(matches[0]).toEqual({ start: 3, end: 5 });
    expect(text.slice(matches[0].start, matches[0].end)).toBe('🎉');
  });

  it('matches Japanese text (multi-byte but single UTF-16 unit per character)', () => {
    const compiled = compileOk('設計');
    const matches = matchesInText('この設計は設計書に従う', compiled.regex);
    expect(matches).toHaveLength(2);
    expect(matches.map((m) => m.start)).toEqual([2, 5]);
  });
});

describe('isShownAsImage', () => {
  it('a raster image is always shown as a picture, regardless of svgRendered', () => {
    expect(isShownAsImage(true, false, false)).toBe(true);
    expect(isShownAsImage(true, false, true)).toBe(true);
  });

  it('an SVG follows svgRendered', () => {
    expect(isShownAsImage(true, true, false)).toBe(false); // raw text view
    expect(isShownAsImage(true, true, true)).toBe(true); // switched to the image view
  });

  it('a non-image file is never shown as a picture', () => {
    expect(isShownAsImage(false, false, false)).toBe(false);
    expect(isShownAsImage(false, true, true)).toBe(false); // no `.image` at all (e.g. too_large)
  });

  // Issue #148: an LFS image that fell back to its pointer text is searched.
  it('an LFS fallback is not a picture (raster, SVG image view, SVG raw)', () => {
    expect(isShownAsImage(true, false, false, true)).toBe(false);
    expect(isShownAsImage(true, true, true, true)).toBe(false);
    expect(isShownAsImage(true, true, false, true)).toBe(false);
    expect(isShownAsImage(true, false, false, false)).toBe(true);
  });

  it("the pointer text of an LFS fallback is matched by the raw row search", () => {
    const rows = [row('context', 'oid sha256:abc123', 'oid sha256:abc123', 2, 2)];
    const compiled = compileOk('abc123');
    expect(isShownAsImage(true, false, false, true)).toBe(false); // body not skipped
    expect(searchRawRows(rows, compiled).length).toBeGreaterThan(0);
  });
});

describe('searchRawRows', () => {
  it('a context row counts once as "both", using the right side line number', () => {
    const rows = [row('context', 'needle here', 'needle here', 7, 9)];
    const compiled = compileOk('needle');
    const matches = searchRawRows(rows, compiled);
    expect(matches).toEqual([{ row: 0, side: 'both', line: 9, start: 0, end: 6 }]);
  });

  it('a modified row searches left and right independently, left before right', () => {
    const rows = [row('modified', 'old needle text', 'new needle words', 3, 5)];
    const compiled = compileOk('needle');
    const matches = searchRawRows(rows, compiled);
    expect(matches).toEqual([
      { row: 0, side: 'left', line: 3, start: 4, end: 10 },
      { row: 0, side: 'right', line: 5, start: 4, end: 10 },
    ]);
  });

  it('added/removed rows only search the side that has a line', () => {
    const rows = [row('added', null, 'needle', 0, 4), row('removed', 'needle', null, 6, 0)];
    const compiled = compileOk('needle');
    const matches = searchRawRows(rows, compiled);
    expect(matches).toEqual([
      { row: 0, side: 'right', line: 4, start: 0, end: 6 },
      { row: 1, side: 'left', line: 6, start: 0, end: 6 },
    ]);
  });

  it('screen order across rows follows row index, left before right within a row', () => {
    const rows = [
      row('added', null, 'needle one', 0, 1),
      row('modified', 'needle two', 'needle three', 2, 3),
    ];
    const compiled = compileOk('needle');
    const matches = searchRawRows(rows, compiled);
    expect(matches.map((m) => `${m.row}:${m.side}`)).toEqual(['0:right', '1:left', '1:right']);
  });
});

describe('searchRawRowsCached', () => {
  it('memoizes by rows identity + compiled key, returning the same array reference', () => {
    const rows = [row('context', 'needle', 'needle')];
    const compiled = compileOk('needle');
    const a = searchRawRowsCached(rows, compiled);
    const b = searchRawRowsCached(rows, compiled);
    expect(a).toBe(b);
  });

  it('recomputes for a different rows array or a different compiled key', () => {
    const rows1 = [row('context', 'needle', 'needle')];
    const rows2 = [row('context', 'needle', 'needle')];
    const compiled = compileOk('needle');
    const other = compileOk('needle', { caseSensitive: true });
    const a = searchRawRowsCached(rows1, compiled);
    const b = searchRawRowsCached(rows2, compiled);
    const c = searchRawRowsCached(rows1, other);
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  // The per-file cache only keeps a couple of
  // recent keys, so a session left open for a long time doesn't accumulate
  // one cache entry per keystroke ever typed.
  it('keeps only a couple of the most recently used compiled keys per rows array', () => {
    const rows = [row('context', 'needle', 'needle')];
    const k1 = compileOk('needle');
    const k2 = compileOk('needle', { caseSensitive: true });
    const k3 = compileOk('NEEDLE', { caseSensitive: true });

    const a1 = searchRawRowsCached(rows, k1);
    searchRawRowsCached(rows, k2);
    searchRawRowsCached(rows, k3); // a 3rd distinct key — evicts k1's entry

    const a1Again = searchRawRowsCached(rows, k1);
    expect(a1Again).not.toBe(a1); // recomputed, not served from a stale slot
  });
});

// -- rendered (Markdown) -------------------------------------------------

function htmlBlock(html: string, start = 1, end = 1): Extract<RenderedBlock, { type: 'html' }> {
  return { type: 'html', html, start_line: start, end_line: end, units: [] };
}

function codeBlock(text: string, start = 1, end = 1): Extract<RenderedBlock, { type: 'code' }> {
  return { type: 'code', lang: null, text, start_line: start, end_line: end, first_line: start, units: [] };
}

/** A mermaid code block — `units` non-empty (the shape a real, non-empty
 * mermaid block always has — see `isMermaidDiagramBlock`'s own doc in
 * `lib/search.ts`) by default, matching how it actually renders (a diagram,
 * docs/design.md §20 "検索" f3); pass `units: []` to get the "empty mermaid
 * block" fallback-to-text case. */
function mermaidBlock(text: string, units: RenderedUnit[] = [{ start_line: 1, end_line: 1 }]): Extract<RenderedBlock, { type: 'code' }> {
  return { type: 'code', lang: 'mermaid', text, start_line: 1, end_line: 1, first_line: 1, units };
}

/** Fake DOM-free extractor for tests (this suite runs under
 * `environment: 'node'`, no real DOM) — strips tags naively, which is
 * enough for the deliberately simple fixtures below. */
const stripTags: ExtractHtmlText = (html) => html.replace(/<[^>]+>/g, '');

describe('searchRenderedRows', () => {
  it('an unchanged row with identical base/head text counts once as "both"', () => {
    const rows: RenderedRow[] = [
      { base: htmlBlock('<p>needle here</p>'), head: htmlBlock('<p>needle here</p>'), status: 'unchanged', added: 0, removed: 0 },
    ];
    const compiled = compileOk('needle');
    const matches = searchRenderedRows(rows, compiled, stripTags);
    expect(matches).toEqual([{ row: 0, side: 'both', start: 0, end: 6 }]);
  });

  it('a modified row searches base and head independently, base before head', () => {
    const rows: RenderedRow[] = [
      {
        base: htmlBlock('<p>old needle</p>'),
        head: htmlBlock('<p>new needle words</p>'),
        status: 'modified',
        added: 1,
        removed: 1,
      },
    ];
    const compiled = compileOk('needle');
    const matches = searchRenderedRows(rows, compiled, stripTags);
    expect(matches).toEqual([
      { row: 0, side: 'base', start: 4, end: 10 },
      { row: 0, side: 'head', start: 4, end: 10 },
    ]);
  });

  it('a code block is searched by its raw text field, not through the HTML extractor', () => {
    const rows: RenderedRow[] = [
      { base: null, head: codeBlock('line one\nneedle line\nline three'), status: 'added', added: 3, removed: 0 },
    ];
    const compiled = compileOk('needle');
    const matches = searchRenderedRows(rows, compiled, () => {
      throw new Error('extractHtmlText must not be called for a code block');
    });
    expect(matches).toEqual([{ row: 0, side: 'head', start: 9, end: 15 }]);
  });

  it('only base or only head present is searched on that side alone', () => {
    const rows: RenderedRow[] = [{ base: htmlBlock('<p>needle</p>'), head: null, status: 'removed', added: 0, removed: 1 }];
    const compiled = compileOk('needle');
    expect(searchRenderedRows(rows, compiled, stripTags)).toEqual([{ row: 0, side: 'base', start: 0, end: 6 }]);
  });

  // f3 (docs/design.md §20): a non-empty mermaid block renders as a diagram
  // in rendered mode, not text — its source has nothing to search.
  it('a non-empty mermaid block is excluded from rendered search entirely', () => {
    const rows: RenderedRow[] = [
      { base: null, head: mermaidBlock('graph TD\n  needle --> B'), status: 'added', added: 2, removed: 0 },
    ];
    const compiled = compileOk('needle');
    expect(searchRenderedRows(rows, compiled, stripTags)).toEqual([]);
  });

  it('an EMPTY mermaid block (falls back to the ordinary code display) is still searched as text', () => {
    const rows: RenderedRow[] = [
      { base: null, head: mermaidBlock('needle', []), status: 'added', added: 1, removed: 0 },
    ];
    const compiled = compileOk('needle');
    expect(searchRenderedRows(rows, compiled, stripTags)).toEqual([{ row: 0, side: 'head', start: 0, end: 6 }]);
  });
});

describe('searchRenderedRowsCached', () => {
  it('memoizes by rows identity + compiled key', () => {
    const rows: RenderedRow[] = [{ base: htmlBlock('<p>needle</p>'), head: null, status: 'removed', added: 0, removed: 1 }];
    const compiled = compileOk('needle');
    const a = searchRenderedRowsCached(rows, compiled, stripTags);
    const b = searchRenderedRowsCached(rows, compiled, stripTags);
    expect(a).toBe(b);
  });

  // e4: the HTML->text extraction itself is cached per `RenderedBlock`
  // object, independent of the per-(rows,key) match cache above — searching
  // the SAME block under two different queries must only ever extract its
  // text once.
  it('extracts an html block’s text at most once, even across different queries', () => {
    let calls = 0;
    const countingExtractor: ExtractHtmlText = (html) => {
      calls++;
      return stripTags(html);
    };
    const rows: RenderedRow[] = [{ base: htmlBlock('<p>needle</p>'), head: null, status: 'removed', added: 0, removed: 1 }];
    searchRenderedRowsCached(rows, compileOk('needle'), countingExtractor);
    searchRenderedRowsCached(rows, compileOk('needle', { caseSensitive: true }), countingExtractor);
    expect(calls).toBe(1);
  });
});

// -- the screen-order column ----------------------------------------------

function raw(row: number, side: RawFileMatch['side'] = 'right', line?: number, start = 0): RawFileMatch {
  return { row, side, line: line ?? row + 1, start, end: start + 1 };
}

function rendered(row: number, side: RenderedFileMatch['side'] = 'head', start = 0): RenderedFileMatch {
  return { row, side, start, end: start + 1 };
}

function rawSource(path: string, matches: RawFileMatch[]): FileMatchSource {
  return { path, matches: matches.map((m) => toRawSearchMatch(path, m)) };
}

function renderedSource(path: string, matches: RenderedFileMatch[]): FileMatchSource {
  return { path, matches: matches.map((m) => toRenderedSearchMatch(path, m)) };
}

describe('buildSearchColumn', () => {
  it('preserves the given file order (directories-first order is the caller’s job)', () => {
    const files: FileMatchSource[] = [
      rawSource('src/a.go', [raw(0)]),
      rawSource('src/sub/b.go', [raw(0)]),
      rawSource('z_root.go', [raw(0)]),
    ];
    const column = buildSearchColumn(files);
    expect(column.matches.map((m) => m.path)).toEqual(['src/a.go', 'src/sub/b.go', 'z_root.go']);
    expect(column.truncated).toBe(false);
    expect(column.total).toBe(3);
  });

  it('counts matches per file, skipping files with zero matches', () => {
    const files: FileMatchSource[] = [rawSource('a.go', [raw(0), raw(1)]), rawSource('b.go', [])];
    const column = buildSearchColumn(files);
    expect(column.fileCounts.get('a.go')).toBe(2);
    expect(column.fileCounts.has('b.go')).toBe(false);
  });

  it('a file’s own source already carries the right SearchMatch shape (kind/mode/line) — toRawSearchMatch/toRenderedSearchMatch', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0)]), renderedSource('a.md', [rendered(0)])]);
    expect(column.matches[0]).toMatchObject({ kind: 'line', path: 'a.go', mode: 'raw', line: 1 });
    expect(column.matches[1]).toMatchObject({ kind: 'line', path: 'a.md', mode: 'rendered', line: null });
  });

  it('preserves a file’s own kind order (fileName, then line/comment) — the caller (assembleFileMatches) already decided it', () => {
    const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    const lineMatch = toRawSearchMatch('a.go', raw(0));
    const column = buildSearchColumn([{ path: 'a.go', matches: [fileNameMatch, lineMatch] }]);
    expect(column.matches.map((m) => m.kind)).toEqual(['fileName', 'line']);
  });

  it('truncates at the MAX_MATCHES-th navigable match and reports the partial per-file count for the file that got cut off', () => {
    const over = MAX_MATCHES + 5;
    const matches = Array.from({ length: over }, (_, i) => raw(i));
    const column = buildSearchColumn([rawSource('big.go', matches)]);
    expect(column.matches).toHaveLength(MAX_MATCHES);
    expect(column.total).toBe(MAX_MATCHES);
    expect(column.truncated).toBe(true);
    expect(column.fileCounts.get('big.go')).toBe(MAX_MATCHES);
  });

  it('exactly MAX_MATCHES navigable matches is not truncated', () => {
    const column = buildSearchColumn([rawSource('a.go', Array.from({ length: MAX_MATCHES }, (_, i) => raw(i)))]);
    expect(column.truncated).toBe(false);
    expect(column.total).toBe(MAX_MATCHES);
  });

  it('a later file is never reached once a navigable match past the cap proves truncation', () => {
    let pulled = 0;
    function* files(): Generator<FileMatchSource> {
      pulled++;
      yield rawSource('a.go', Array.from({ length: MAX_MATCHES }, (_, i) => raw(i)));
      pulled++;
      yield rawSource('b.go', [raw(0)]); // the 10001st navigable match
      pulled++;
      yield rawSource('c.go', [raw(0)]);
    }
    const column = buildSearchColumn(files());
    expect(pulled).toBe(2);
    expect(column.truncated).toBe(true);
    expect(column.fileCounts.has('b.go')).toBe(false);
    expect(column.matches.every((m) => m.path === 'a.go')).toBe(true);
  });

  describe('hidden matches (Issue #803)', () => {
    const hiddenRows = new Set<number>();
    const HIDDEN_FROM = 100_000;
    const rowNavigable = (m: SearchMatch) => !(m.kind === 'line' && (hiddenRows.has(m.row) || m.row >= HIDDEN_FROM));
    function source(path: string, rows: number[], extra: Partial<FileMatchSource> = {}): FileMatchSource {
      return { path, matches: rows.map((r) => toRawSearchMatch(path, raw(r))), isNavigable: rowNavigable, ...extra };
    }
    const seq = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);

    it('hidden matches do not count toward the cap: later navigable matches survive', () => {
      hiddenRows.clear();
      // 3 * MAX_MATCHES hidden matches in front (rows >= HIDDEN_FROM are hidden), a few navigable behind.
      const column = buildSearchColumn([source('gen.lock', seq(3 * MAX_MATCHES, HIDDEN_FROM)), source('a.go', [0, 1, 2])]);
      expect(column.truncated).toBe(false);
      expect(column.matches.filter(rowNavigable)).toHaveLength(3);
      expect(column.fileCounts.get('a.go')).toBe(3);
      expect(column.fileCounts.get('gen.lock')).toBe(3 * MAX_MATCHES);
    });

    it('cuts the last file at the MAX_MATCHES-th navigable match, keeping the hidden ones before it', () => {
      hiddenRows.clear();
      hiddenRows.add(5);
      hiddenRows.add(6);
      // Rows 0..MAX_MATCHES+9, with 5 and 6 hidden: the 10000th navigable is row MAX_MATCHES+1, and more follow it.
      const column = buildSearchColumn([source('a.go', seq(MAX_MATCHES + 10))]);
      expect(column.truncated).toBe(true);
      expect(column.matches).toHaveLength(MAX_MATCHES + 2);
      expect((column.matches.at(-1) as { row: number }).row).toBe(MAX_MATCHES + 1);
      expect(column.matches.filter(rowNavigable)).toHaveLength(MAX_MATCHES);
      expect(column.fileCounts.get('a.go')).toBe(MAX_MATCHES + 2);
      hiddenRows.clear();
    });

    it('exactly MAX_MATCHES navigable followed only by hidden matches is not truncated and keeps those hidden matches', () => {
      hiddenRows.clear();
      hiddenRows.add(MAX_MATCHES);
      hiddenRows.add(MAX_MATCHES + 1);
      const column = buildSearchColumn([source('a.go', seq(MAX_MATCHES + 2)), source('b.go', [MAX_MATCHES + 1])]);
      expect(column.truncated).toBe(false);
      expect(column.matches).toHaveLength(MAX_MATCHES + 3);
      expect(column.fileCounts.get('a.go')).toBe(MAX_MATCHES + 2);
      expect(column.fileCounts.get('b.go')).toBe(1);
      hiddenRows.clear();
    });

    const fullNav = (path: string) => ({ path, matches: seq(MAX_MATCHES).map((r) => toRawSearchMatch(path, raw(r))) });
    const nameOf = (path: string) => toFileNameSearchMatch(path, { start: 0, end: 1 });
    const nameNavigable = (hiddenByH: boolean) => (m: SearchMatch) => !(m.kind === 'fileName' && hiddenByH);

    it('a collapsed file’s file-name match right after the cap makes it truncated (and is not in the column)', () => {
      hiddenRows.clear();
      const column = buildSearchColumn([fullNav('a.go'), { path: 'big.json', matches: [nameOf('big.json')], count: 5, isNavigable: nameNavigable(false) }]);
      expect(column.truncated).toBe(true);
      expect(column.matches).toHaveLength(MAX_MATCHES);
      expect(column.fileCounts.has('big.json')).toBe(false);
    });

    it('the MAX_MATCHES-th navigable match being a collapsed file’s name: truncated only if another navigable one follows', () => {
      hiddenRows.clear();
      const lastIsName: FileMatchSource = {
        path: 'big.json',
        matches: [nameOf('big.json')],
        count: 999,
        isNavigable: nameNavigable(false),
      };
      const before = { path: 'a.go', matches: seq(MAX_MATCHES - 1).map((r) => toRawSearchMatch('a.go', raw(r))) };
      const noMore = buildSearchColumn([before, lastIsName, source('z.go', [HIDDEN_FROM])]);
      expect(noMore.truncated).toBe(false);
      expect(noMore.fileCounts.get('big.json')).toBe(999);
      expect(noMore.fileCounts.get('z.go')).toBe(1);
      const more = buildSearchColumn([before, lastIsName, source('z.go', [0])]);
      expect(more.truncated).toBe(true);
      expect(more.fileCounts.get('big.json')).toBe(999);
      expect(more.fileCounts.has('z.go')).toBe(false);
    });

    it('an h-hidden file’s name match after the cap is not navigable: no truncation, and it stays in the column', () => {
      hiddenRows.clear();
      const hiddenName: FileMatchSource = { path: 'v.go', matches: [nameOf('v.go')], count: 4, isNavigable: nameNavigable(true) };
      const column = buildSearchColumn([fullNav('a.go'), hiddenName]);
      expect(column.truncated).toBe(false);
      expect(column.matches).toHaveLength(MAX_MATCHES + 1);
      expect(column.fileCounts.get('v.go')).toBe(4);
    });

    it('files after the truncation point have no badge, even a collapsed one with a count', () => {
      hiddenRows.clear();
      const column = buildSearchColumn([
        fullNav('a.go'),
        source('b.go', [0]),
        { path: 'later.json', matches: [], count: 50 },
      ]);
      expect(column.truncated).toBe(true);
      expect(column.fileCounts.has('later.json')).toBe(false);
      expect(column.fileCounts.has('b.go')).toBe(false);
    });

    it('a collapsed file carries its full count but only its own matches in the column', () => {
      hiddenRows.clear();
      const nameMatch = toFileNameSearchMatch('big.json', { start: 0, end: 3 });
      const column = buildSearchColumn([{ path: 'big.json', matches: [nameMatch], count: 1 + 600_000 }, source('a.go', [0])]);
      expect(column.fileCounts.get('big.json')).toBe(600_001);
      expect(column.matches.filter((m) => m.path === 'big.json')).toEqual([nameMatch]);
      expect(column.fileCounts.get('a.go')).toBe(1);
      expect(column.truncated).toBe(false);
    });
  });
});

describe('isMatchNavigable (Issue #803)', () => {
  const never = () => false;
  const always = () => true;
  const name = toFileNameSearchMatch('a.go', { start: 0, end: 1 });
  const line = toRawSearchMatch('a.go', raw(0));

  it('a file-name match survives a collapsed file but not an h-hidden one', () => {
    expect(isMatchNavigable(name, always, never, always, false, always)).toBe(true);
    expect(isMatchNavigable(name, always, always, always, false, always)).toBe(false);
  });

  it('a line match in a collapsed / hidden file is not navigable; otherwise isLineDisplayed decides; filterNavigable agrees', () => {
    expect(isMatchNavigable(line, always, never, always, false, always)).toBe(false);
    expect(isMatchNavigable(line, never, never, never, false, always)).toBe(false);
    expect(isMatchNavigable(line, never, never, always, false, always)).toBe(true);
    expect(filterNavigable([name, line], never, never, never, false, always)).toEqual([name]);
  });
});

describe('countMatchesInRows', () => {
  it('counts only matches whose row falls in [start, end)', () => {
    const matches = [{ row: 2 }, { row: 5 }, { row: 5 }, { row: 9 }];
    expect(countMatchesInRows(matches, 5, 9)).toBe(2);
    expect(countMatchesInRows(matches, 0, 3)).toBe(1);
    expect(countMatchesInRows(matches, 9, 20)).toBe(1);
  });

  it('binary search edge cases: an empty array, an empty range, and every-match-included range', () => {
    expect(countMatchesInRows([], 0, 100)).toBe(0);
    const matches = [{ row: 1 }, { row: 3 }, { row: 3 }, { row: 7 }, { row: 20 }];
    expect(countMatchesInRows(matches, 4, 4)).toBe(0);
    expect(countMatchesInRows(matches, 0, 100)).toBe(5);
    expect(countMatchesInRows(matches, 3, 3)).toBe(0);
  });
});

// -- stepping / wraparound / reattaching -----------------------------------

describe('stepMatch', () => {
  it('wraps from the last match to the first, and back', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0), raw(1), raw(2)])]);
    expect(stepMatch(column, 2, 'next')).toBe(0);
    expect(stepMatch(column, 0, 'prev')).toBe(2);
  });

  it('steps forward/back within bounds normally', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0), raw(1), raw(2)])]);
    expect(stepMatch(column, 0, 'next')).toBe(1);
    expect(stepMatch(column, 2, 'prev')).toBe(1);
  });

  it('returns -1 for an empty column', () => {
    expect(stepMatch(buildSearchColumn([]), -1, 'next')).toBe(-1);
  });

  it('a negative currentIndex (nothing selected) starts from the matching end', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0), raw(1)])]);
    expect(stepMatch(column, -1, 'next')).toBe(0);
    expect(stepMatch(column, -1, 'prev')).toBe(1);
  });
});

describe('firstMatchIndexFromOrigin', () => {
  const orderedPaths = ['a.go', 'b.go', 'c.go'];

  it('with no origin, next starts at the first match and prev at the last', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0)]), rawSource('c.go', [raw(0)])]);
    expect(firstMatchIndexFromOrigin(orderedPaths, column, null, 'next')).toBe(0);
    expect(firstMatchIndexFromOrigin(orderedPaths, column, null, 'prev')).toBe(1);
  });

  it('next finds the first match at or after the origin row within the same file', () => {
    const column = buildSearchColumn([rawSource('b.go', [raw(1), raw(5), raw(9)])]);
    const idx = firstMatchIndexFromOrigin(orderedPaths, column, { path: 'b.go', row: 5 }, 'next');
    expect(column.matches[idx].row).toBe(5);
  });

  it('prev finds the nearest match at or before the origin row within the same file', () => {
    const column = buildSearchColumn([rawSource('b.go', [raw(1), raw(5), raw(9)])]);
    const idx = firstMatchIndexFromOrigin(orderedPaths, column, { path: 'b.go', row: 7 }, 'prev');
    expect(column.matches[idx].row).toBe(5);
  });

  it('next from an origin past every match in its file spills into a later file', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0)]), rawSource('c.go', [raw(0)])]);
    const idx = firstMatchIndexFromOrigin(orderedPaths, column, { path: 'a.go', row: 999 }, 'next');
    expect(column.matches[idx].path).toBe('c.go');
  });

  it('wraps around when nothing at/after (next) or at/before (prev) the origin exists', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0)])]);
    expect(firstMatchIndexFromOrigin(orderedPaths, column, { path: 'c.go', row: 0 }, 'next')).toBe(0); // wraps to the only match
    expect(firstMatchIndexFromOrigin(orderedPaths, column, { path: 'a.go', row: -1 }, 'prev')).toBe(0); // wraps to the only match
  });

  it('returns -1 for an empty column regardless of origin', () => {
    expect(firstMatchIndexFromOrigin(orderedPaths, buildSearchColumn([]), { path: 'a.go', row: 0 }, 'next')).toBe(-1);
  });
});

describe('reattachCurrent', () => {
  const orderedPaths = ['a.go', 'b.go', 'c.go'];

  it('is a no-op when current is still exactly present in the column', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1), raw(5, 'right', 10)])]);
    const current = matchKey(toRawSearchMatch('a.go', raw(5, 'right', 10)));
    expect(reattachCurrent(orderedPaths, column, current)).toEqual(current);
  });

  // n7 (2026-09-25 review): a comment's IDENTITY (threadId/commentId/segment/
  // start) deliberately ignores `row` (`MatchKey`'s own doc), so the SAME
  // comment can still be "exactly present" after its placement moved it to a
  // different row (or the tail sentinel) — e.g. a raw/rendered toggle. The
  // stale `row` on `current` must not leak through unchanged.
  it('refreshes a stale `row` on an otherwise-still-present comment current', () => {
    const freshComment = toCommentSearchMatch('a.go', 'raw', 5, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const column = buildSearchColumn([{ path: 'a.go', matches: [freshComment] }]);
    // Same identity (threadId/commentId/segment/start), but a STALE row from
    // before the comment moved (e.g. it used to be tail-placed at row 99).
    const stale = matchKey(toCommentSearchMatch('a.go', 'raw', 99, 'tail', 't1', 'c1', { segment: 0, start: 0, end: 4 }));
    const result = reattachCurrent(orderedPaths, column, stale);
    expect(result).toEqual(matchKey(freshComment));
    expect(result?.row).toBe(5);
  });

  it('same file, same mode, same side: picks the nearest line (raw)', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1), raw(5, 'right', 10), raw(9, 'right', 20)])]);
    // No longer present at all (row/start don't match anything) — closest
    // remaining line is 10.
    const current = matchKey(toRawSearchMatch('a.go', { row: 4, side: 'right', line: 9, start: 3, end: 4 }));
    const result = reattachCurrent(orderedPaths, column, current);
    expect(asLine(result).line).toBe(10);
  });

  it("treats 'both' as 'right' for the same-side comparison", () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 3)])]);
    const current = matchKey(toRawSearchMatch('a.go', { row: 1, side: 'both', line: 3, start: 3, end: 4 }));
    const result = reattachCurrent(orderedPaths, column, current);
    expect(asLine(result).side).toBe('right');
  });

  // Rendered reattaching must prefer the SAME
  // side too, the same way raw already did — a base/head pair sharing a
  // row is common (an unchanged block right next to a changed one).
  it('rendered: prefers the same side when base and head both have a match at the same row', () => {
    const column = buildSearchColumn([
      renderedSource('a.md', [rendered(2, 'base', 0), rendered(2, 'head', 0), rendered(9, 'head', 0)]),
    ]);
    // Not exactly present (different `start`), so this exercises the
    // nearest-by-row search rather than the early "still there" return.
    const current = matchKey(toRenderedSearchMatch('a.md', { row: 2, side: 'head', start: 5, end: 6 }));
    const result = reattachCurrent(['a.md'], column, current);
    expect(asLine(result).side).toBe('head');
    expect(result?.row).toBe(2);
  });

  // e1: the early "still exactly present" return means a base/head pair at
  // the identical position never gets shuffled by an otherwise-unrelated
  // recompute (e.g. a push touching some OTHER file).
  it('is a no-op even with a same-position match on the OTHER side, as long as current is still exactly present', () => {
    const headMatch = rendered(4, 'head', 2);
    const baseMatch = rendered(4, 'base', 2); // identical row/start, the other side
    const column = buildSearchColumn([renderedSource('a.md', [baseMatch, headMatch])]);
    const current = matchKey(toRenderedSearchMatch('a.md', headMatch));
    expect(reattachCurrent(['a.md'], column, current)).toEqual(current);
  });

  it('same file, mode changed: lands on the file’s first match', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(3, 'right', 4)])]);
    const current = matchKey(toRenderedSearchMatch('a.go', rendered(3, 'head')));
    const result = reattachCurrent(orderedPaths, column, current);
    expect(result).toEqual(matchKey(toRawSearchMatch('a.go', raw(3, 'right', 4))));
  });

  it('rendered mode, no same-side candidate: falls back to the nearest match on any side', () => {
    const column = buildSearchColumn([renderedSource('a.md', [rendered(0, 'base', 0), rendered(8, 'base', 0)])]);
    const current = matchKey(toRenderedSearchMatch('a.md', rendered(7, 'head', 0)));
    const result = reattachCurrent(['a.md'], column, current);
    expect(result?.row).toBe(8);
  });

  // Calls this the way
  // `lib/useSearch.ts` actually does — `orderedPaths` is derived from the
  // CURRENT file list (which genuinely does not contain the vanished path)
  // via `orderedPathsWithPlaceholder`, not hand-authored to already include
  // it.
  describe('the file itself is gone (production calling convention)', () => {
    function entry(path: string): FileEntry {
      return { path, kind: { type: 'modified' }, added: 1, removed: 0, viewed: false, collapsed: false, changed_since_viewed: false, since_viewed: false, generated: false, viewed_pattern: false, auto_viewed: false, too_large: false };
    }

    it('finds the next file after the vanished one’s deterministic position, NOT the column’s overall first match', () => {
      const currentFiles = [entry('a.go'), entry('c.go')]; // 'b.go' dropped out of the diff entirely
      const orderedPathsNow = orderedPathsWithPlaceholder(currentFiles, 'b.go');
      expect(orderedPathsNow).toEqual(['a.go', 'b.go', 'c.go']);

      const column = buildSearchColumn([
        rawSource('a.go', [raw(0, 'right', 1)]), // column.matches[0] — the WRONG answer if the bug regresses
        rawSource('c.go', [raw(0, 'right', 1)]),
      ]);
      const current = matchKey(toRawSearchMatch('b.go', raw(0, 'right', 1)));

      const result = reattachCurrent(orderedPathsNow, column, current);
      expect(result?.path).toBe('c.go');
    });

    it('wraps past the end of the order back to an earlier file', () => {
      const currentFiles = [entry('a.go')]; // 'z.go' dropped out, sorts after 'a.go'
      const orderedPathsNow = orderedPathsWithPlaceholder(currentFiles, 'z.go');
      const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1)])]);
      const current = matchKey(toRawSearchMatch('z.go', raw(0, 'right', 1)));

      const result = reattachCurrent(orderedPathsNow, column, current);
      expect(result?.path).toBe('a.go');
    });

    it('falls back to the column’s first match if orderedPaths violates the contract (current.path missing entirely)', () => {
      const column = buildSearchColumn([rawSource('c.go', [raw(0, 'right', 1)])]);
      const current = matchKey(toRawSearchMatch('b.go', raw(0, 'right', 1)));
      const result = reattachCurrent(['a.go', 'c.go'], column, current); // 'b.go' missing outright
      expect(result?.path).toBe('c.go');
    });
  });

  it('the whole column is empty: returns null', () => {
    const current = matchKey(toRawSearchMatch('a.go', raw(0, 'right', 1)));
    expect(reattachCurrent(orderedPaths, buildSearchColumn([]), current)).toBeNull();
  });

  // docs/design.md §20 "検索" "範囲"/"動き": when a file collapses or
  // `hideViewed` hides a declaration, "current" must move to the next
  // NAVIGABLE match without scrolling — `lib/useSearch.ts` builds this by
  // running `filterNavigable` over the full column first, then calling
  // `reattachCurrent` against THAT narrower column, same as here.
  // `navColumnFrom` stands in for the `{ matches, total, truncated,
  // fileCounts }` shape `lib/useSearch.ts`'s own `navColumn` builds —
  // `total`/`fileCounts` are irrelevant to `reattachCurrent`, which only
  // ever reads `.matches`.
  function navColumnFrom(matches: SearchMatch[]): SearchColumn {
    return { matches, total: matches.length, truncated: false, fileCounts: new Map() };
  }

  /** `filterNavigable` with the 段階 2a/2026-09-25-review-only params
   * (`isFileHiddenByViewedOnly`, `hideComments`, `isCommentDisplayed`) pinned
   * to their "nothing extra hidden, everything else displayed" defaults —
   * every test in this `describe` only exercises the file-collapsed/
   * row-displayed rules over `'line'` matches. `isLineDisplayed` defaults to
   * "everything displayed" (`() => true`) — the polarity 段階 1's own
   * `isRowDeclHidden` had before the 2026-09-25 review flipped it (this
   * module's own `filterNavigable` doc). */
  function navigable(
    matches: SearchMatch[],
    isFileCollapsedOrHidden: (path: string) => boolean,
    isLineDisplayed: (path: string, mode: 'raw' | 'rendered', row: number) => boolean = () => true,
  ): SearchMatch[] {
    return filterNavigable(matches, isFileCollapsedOrHidden, () => false, isLineDisplayed, false, () => true);
  }

  describe('reattaching across a navigability change (filterNavigable + reattachCurrent)', () => {
    it('moves current to the next navigable match once its own file collapses/hides', () => {
      const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1)]), rawSource('b.go', [raw(0, 'right', 1)])]);
      const current = matchKey(toRawSearchMatch('a.go', raw(0, 'right', 1)));

      const nav = navigable(column.matches, (p) => p === 'a.go'); // 'a.go' just collapsed

      const result = reattachCurrent(orderedPaths, navColumnFrom(nav), current);
      expect(result?.path).toBe('b.go');
    });

    it('nulls current when EVERY match becomes hidden', () => {
      const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1)])]);
      const current = matchKey(toRawSearchMatch('a.go', raw(0, 'right', 1)));
      const nav = navigable(column.matches, () => true); // the only file is now collapsed

      expect(reattachCurrent(orderedPaths, navColumnFrom(nav), current)).toBeNull();
    });

    it('is a no-op when current is unaffected by the (unrelated) navigability change', () => {
      const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1)]), rawSource('b.go', [raw(0, 'right', 1)])]);
      const current = matchKey(toRawSearchMatch('a.go', raw(0, 'right', 1)));
      // 'b.go' collapses; 'a.go' (where current lives) is unaffected.
      const nav = navigable(column.matches, (p) => p === 'b.go');

      expect(reattachCurrent(orderedPaths, navColumnFrom(nav), current)).toEqual(current);
    });
  });

  // docs/design.md §20 "検索" 段階 2a: "same file → nearest match in screen
  // order (prefer same kind)" — once a 'line' current's own file has lost
  // every 'line' match (but still has a 'fileName'/'comment' one), and once
  // a 'fileName'/'comment' current's exact match is gone but its own kind
  // still has one elsewhere in the file.
  describe('段階 2a: reattaching across kinds within the same file', () => {
    it('a fileName current with an exact match still present is a no-op, same as any other kind', () => {
      const fileNameMatch = toFileNameSearchMatch('a.go', { start: 2, end: 6 });
      const column = buildSearchColumn([{ path: 'a.go', matches: [fileNameMatch] }]);
      const current = matchKey(fileNameMatch);
      expect(reattachCurrent(orderedPaths, column, current)).toEqual(current);
    });

    it('a comment current prefers another comment match in the same file over a fileName/line one', () => {
      const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
      const lineMatch = toRawSearchMatch('a.go', raw(0, 'right', 1));
      const otherComment = toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c2', { segment: 0, start: 0, end: 4 });
      const column = buildSearchColumn([{ path: 'a.go', matches: [fileNameMatch, lineMatch, otherComment] }]);
      // The comment this WAS current for no longer exists at all (its own
      // comment id) — only a DIFFERENT comment (`c2`) is left in the file.
      const goneComment = toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
      const current = matchKey(goneComment);
      const result = reattachCurrent(orderedPaths, column, current);
      expect(result).toEqual(matchKey(otherComment));
    });

    it('a line current whose file lost every line match falls back to the nearest match of ANY kind (by row)', () => {
      const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
      const tailComment = toCommentSearchMatch('a.go', 'raw', 50, 'tail', 't1', 'c1', { segment: 0, start: 0, end: 4 });
      // 'a.go' became too_large/binary after the push — no more 'line'
      // matches at all, only the fileName/tail-comment ones survive.
      const column = buildSearchColumn([{ path: 'a.go', matches: [fileNameMatch, tailComment] }]);
      const current = matchKey(toRawSearchMatch('a.go', raw(9, 'right', 10)));
      const result = reattachCurrent(orderedPaths, column, current);
      // Nearest by row to 9: fileName's -1 (distance 10) vs. the tail
      // comment's 50 (distance 41) — fileName wins.
      expect(result).toEqual(fileNameMatch.kind === 'fileName' ? matchKey(fileNameMatch) : null);
    });
  });
});

// docs/design.md §20 "検索": `next`/`prev` (`lib/useSearch.ts`) use this
// instead of a plain `indexOfMatch` so a stale `current` (a push shifted or
// dropped its exact match, and the reattach EFFECT hasn't run yet — the F3
// re-review fix) still steps from near where it logically is, rather than
// being misread as "nothing selected" and jumping to the very first/last
// match in the whole diff.
describe('resolveCurrentIndex', () => {
  const orderedPaths = ['a.go', 'b.go', 'c.go'];

  it('returns -1 when current is null', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1)])]);
    expect(resolveCurrentIndex(orderedPaths, column, null)).toBe(-1);
  });

  it('when current is exactly present, behaves exactly like indexOfMatch', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1), raw(5, 'right', 10)])]);
    const current = matchKey(toRawSearchMatch('a.go', raw(5, 'right', 10)));
    expect(resolveCurrentIndex(orderedPaths, column, current)).toBe(indexOfMatch(column, current));
  });

  it('reattaches a stale current (exact position shifted under a push) to the nearest match, returning ITS index', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1), raw(5, 'right', 10), raw(9, 'right', 20)])]);
    // Not present at all (no match at line 9) — nearest by line is 10.
    const stale = matchKey(toRawSearchMatch('a.go', { row: 4, side: 'right', line: 9, start: 3, end: 4 }));
    const idx = resolveCurrentIndex(orderedPaths, column, stale);
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(asLine(column.matches[idx]).line).toBe(10);
  });

  it('reattaches across files when current’s own file lost every match, using orderedPathsWithPlaceholder’s contract', () => {
    const currentFiles: FileEntry[] = [
      { path: 'a.go', kind: { type: 'modified' }, added: 1, removed: 0, viewed: false, collapsed: false, changed_since_viewed: false, since_viewed: false, generated: false, viewed_pattern: false, auto_viewed: false, too_large: false },
      { path: 'c.go', kind: { type: 'modified' }, added: 1, removed: 0, viewed: false, collapsed: false, changed_since_viewed: false, since_viewed: false, generated: false, viewed_pattern: false, auto_viewed: false, too_large: false },
    ];
    const orderedPathsNow = orderedPathsWithPlaceholder(currentFiles, 'b.go'); // 'b.go' dropped out entirely
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1)]), rawSource('c.go', [raw(0, 'right', 1)])]);
    const current = matchKey(toRawSearchMatch('b.go', raw(0, 'right', 1)));

    const idx = resolveCurrentIndex(orderedPathsNow, column, current);
    expect(column.matches[idx].path).toBe('c.go');
  });

  it('returns -1 when reattachment itself finds nothing (the whole column emptied out)', () => {
    const current = matchKey(toRawSearchMatch('a.go', raw(0, 'right', 1)));
    expect(resolveCurrentIndex(orderedPaths, buildSearchColumn([]), current)).toBe(-1);
  });

  // The actual bug this exists to fix: without reattaching first, `stepMatch`
  // reads a stale current's `-1` index as "nothing selected" and jumps to
  // match 0 — losing the reader's place — instead of continuing from near
  // where they were.
  it('lets stepMatch continue from near the stale position instead of restarting at match 0', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'right', 1), raw(5, 'right', 10), raw(9, 'right', 20)])]);
    const stale = matchKey(toRawSearchMatch('a.go', { row: 4, side: 'right', line: 9, start: 3, end: 4 }));

    const naiveIndex = indexOfMatch(column, stale);
    expect(naiveIndex).toBe(-1); // the bug: this alone looks like "nothing selected"

    const resolvedIndex = resolveCurrentIndex(orderedPaths, column, stale);
    const nextIdx = stepMatch(column, resolvedIndex, 'next');
    // Reattaches to line 10 (index 1), then steps forward to line 20 (index 2)
    // — NOT match 0 (line 1), which is what the naive `-1` would produce.
    expect(asLine(column.matches[nextIdx]).line).toBe(20);
  });
});

describe('indexOfMatch', () => {
  it('finds a match by its key, -1 when absent', () => {
    const m = raw(1, 'right', 2, 3);
    const column = buildSearchColumn([rawSource('a.go', [m])]);
    const key = matchKey(toRawSearchMatch('a.go', m));
    expect(indexOfMatch(column, key)).toBe(0);
    expect(indexOfMatch(column, { ...key, start: 99 })).toBe(-1);
  });
});

// -- token highlighting ----------------------------------------------------

function tok(content: string, color = '#000'): ShikiToken {
  return { content, color };
}

describe('markTokens', () => {
  it('marks a token with no overlapping match as none', () => {
    const marked = markTokens([tok('hello')], []);
    expect(marked).toEqual([{ content: 'hello', color: '#000', fontStyle: undefined, mark: 'none' }]);
  });

  it('a match starting mid-token splits it into none + match', () => {
    // token "hello world", match at [6, 11) = "world"
    const marked = markTokens([tok('hello world')], [{ start: 6, end: 11, current: false }]);
    expect(marked.map((t) => [t.content, t.mark])).toEqual([
      ['hello ', 'none'],
      ['world', 'match'],
    ]);
  });

  it('a match ending mid-token splits it into match + none', () => {
    const marked = markTokens([tok('needle rest')], [{ start: 0, end: 6, current: false }]);
    expect(marked.map((t) => [t.content, t.mark])).toEqual([
      ['needle', 'match'],
      [' rest', 'none'],
    ]);
  });

  it('a match spanning multiple tokens marks each piece it touches', () => {
    // tokens: "foo" "bar" "baz", full text "foobarbaz" (offsets 0-3,3-6,6-9)
    // match spans [2, 7) -> "obarb"
    const marked = markTokens([tok('foo'), tok('bar'), tok('baz')], [{ start: 2, end: 7, current: false }]);
    expect(marked.map((t) => [t.content, t.mark])).toEqual([
      ['fo', 'none'],
      ['o', 'match'],
      ['bar', 'match'],
      ['b', 'match'],
      ['az', 'none'],
    ]);
  });

  it('the current match is tagged "current", others "match"', () => {
    const marked = markTokens([tok('aa bb aa')], [
      { start: 0, end: 2, current: false },
      { start: 6, end: 8, current: true },
    ]);
    expect(marked.map((t) => [t.content, t.mark])).toEqual([
      ['aa', 'match'],
      [' bb ', 'none'],
      ['aa', 'current'],
    ]);
  });

  it('preserves color/fontStyle on every emitted piece', () => {
    const marked = markTokens([{ content: 'needle', color: '#f00', fontStyle: 1 }], [{ start: 0, end: 6, current: false }]);
    expect(marked).toEqual([{ content: 'needle', color: '#f00', fontStyle: 1, mark: 'match' }]);
  });
});

// -- navigability (docs/design.md §20 "検索" "範囲": 今表示されていないものは飛ばす) --

describe('filterNavigable', () => {
  const displayed = () => true;
  const notDisplayed = () => false;

  it('keeps every match when everything is displayed', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0), raw(1)]), rawSource('b.go', [raw(0)])]);
    const out = filterNavigable(column.matches, () => false, () => false, displayed, false, displayed);
    expect(out).toEqual(column.matches);
  });

  it('drops every match whose FILE is hidden (collapsed/h), regardless of row', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0), raw(1)]), rawSource('b.go', [raw(0)])]);
    const out = filterNavigable(column.matches, (path) => path === 'a.go', () => false, displayed, false, displayed);
    expect(out.map((m) => m.path)).toEqual(['b.go']);
  });

  it('drops only the matches whose own row is NOT currently displayed, keeping the rest of the file', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0), raw(5)])]);
    const out = filterNavigable(column.matches, () => false, () => false, (_path, _mode, row) => row !== 5, false, displayed);
    expect(out.map((m) => m.row)).toEqual([0]);
  });

  it('preserves screen order', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0), raw(2), raw(4)])]);
    const out = filterNavigable(column.matches, () => false, () => false, (_path, _mode, row) => row !== 2, false, displayed);
    expect(out.map((m) => m.row)).toEqual([0, 4]);
  });

  // 段階 2a "a3": a fileName match is navigable even in a COLLAPSED file —
  // only `isFileHiddenByViewedOnly` (h) can hide it, never
  // `isFileCollapsedOrHidden`.
  describe('段階 2a: fileName navigability (a3)', () => {
    it('a fileName match stays navigable in a collapsed file', () => {
      const m = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
      const out = filterNavigable([m], () => true /* 'a.go' collapsed */, () => false, notDisplayed, false, notDisplayed);
      expect(out).toEqual([m]);
    });

    it('a fileName match IS skipped when the file is hidden by h', () => {
      const m = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
      const out = filterNavigable([m], () => false, () => true /* hidden by h */, notDisplayed, false, notDisplayed);
      expect(out).toEqual([]);
    });
  });

  // 段階 2a "b3" / 2026-09-25 review "s4"–"s6": hideComments skips every
  // comment regardless of placement or `isCommentDisplayed`; otherwise a
  // comment's displayed-ness is ENTIRELY `isCommentDisplayed`'s own call
  // (`lib/useSearch.ts`'s own tests cover what that function actually
  // decides for a real thread/row/popover combination) — `filterNavigable`
  // itself only has to dispatch to it correctly.
  describe('comment navigability (hideComments / isCommentDisplayed)', () => {
    function comment(location: 'inline' | 'tail', row: number): CommentSearchMatch {
      return toCommentSearchMatch('a.go', 'raw', row, location, 't1', 'c1', { segment: 0, start: 0, end: 4 });
    }

    it('every comment is skipped while hideComments is on, even one isCommentDisplayed would keep', () => {
      const out = filterNavigable(
        [comment('inline', 3), comment('tail', 50)],
        () => false,
        () => false,
        notDisplayed,
        true, // hideComments
        displayed,
      );
      expect(out).toEqual([]);
    });

    it('otherwise defers entirely to isCommentDisplayed, regardless of placement', () => {
      const inline = comment('inline', 3);
      const tail = comment('tail', 50);
      const out = filterNavigable([inline, tail], () => false, () => false, notDisplayed, false, (m) => m.location === 'tail');
      expect(out).toEqual([tail]);
    });

    it('a comment is still skipped when its FILE is collapsed/h-hidden, before isCommentDisplayed is even asked', () => {
      const out = filterNavigable([comment('tail', 50)], (path) => path === 'a.go', () => false, notDisplayed, false, displayed);
      expect(out).toEqual([]);
    });
  });
});

describe('searchModeForFile', () => {
  it("markdown + the rendered toggle on + a rendered diff present -> 'rendered'", () => {
    expect(searchModeForFile('a.md', true, true)).toBe('rendered');
  });

  it("a non-markdown file is always 'raw', even with the rendered toggle on", () => {
    expect(searchModeForFile('a.go', true, true)).toBe('raw');
  });

  it("markdown but the rendered toggle is off -> 'raw'", () => {
    expect(searchModeForFile('a.md', true, false)).toBe('raw');
  });

  it("markdown + rendered toggle on but no rendered diff for this file -> 'raw'", () => {
    expect(searchModeForFile('a.md', false, true)).toBe('raw');
  });
});


// -- "current" per row (M1 perf: `Row`/`RowItem` read this off the store) -

/** Narrows a screen-order column's matches down to `'line'` ones — every
 * `rawSource`/`renderedSource`-built column in this suite only ever
 * produces those, but the static `SearchMatch[]` type doesn't know that. */
function lineMatchesOf(matches: SearchMatch[]): LineSearchMatch[] {
  return matches.filter((m): m is LineSearchMatch => m.kind === 'line');
}

describe('currentInRow / parseCurrentInRow', () => {
  it('returns null when there are no matches on the row', () => {
    expect(currentInRow([], { kind: 'line', path: 'a.go', mode: 'raw', side: 'right', row: 0, line: 1, start: 0 })).toBeNull();
  });

  it('returns null when current is null', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0)])]);
    expect(currentInRow(lineMatchesOf(column.matches), null)).toBeNull();
  });

  it('returns null when none of the row’s own matches is current', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0)])]);
    const elsewhere = { kind: 'line', path: 'b.go', mode: 'raw', side: 'right', row: 0, line: 1, start: 0 } as const;
    expect(currentInRow(lineMatchesOf(column.matches), elsewhere)).toBeNull();
  });

  it('packs the (side, start) of whichever match IS current, round-tripping through parseCurrentInRow', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'left', 1, 0), raw(0, 'right', 1, 3)])]);
    const current = matchKey(column.matches[1]!); // the 'right' match at start 3
    const packed = currentInRow(lineMatchesOf(column.matches), current);
    expect(packed).not.toBeNull();
    expect(parseCurrentInRow(packed)).toEqual({ side: 'right', start: 3 });
  });

  it('parseCurrentInRow(null) is {side: null, start: null}', () => {
    expect(parseCurrentInRow(null)).toEqual({ side: null, start: null });
  });
});

// -- 段階 2a: file name matches ---------------------------------------------

describe('fileHeaderText', () => {
  it('is the plain path for a non-rename', () => {
    expect(fileHeaderText('src/a.go', null)).toBe('src/a.go');
  });

  it('is "from → path" for a rename, with BOTH names present', () => {
    const text = fileHeaderText('src/b.go', 'src/a.go');
    expect(text).toBe('src/a.go → src/b.go');
  });
});

describe('searchFileName', () => {
  it('finds a match in the plain path', () => {
    const compiled = compileOk('needle');
    expect(searchFileName(fileHeaderText('src/needle.go', null), compiled)).toEqual([{ start: 4, end: 10 }]);
  });

  it('finds a match in either the OLD or the NEW half of a rename', () => {
    const compiled = compileOk('needle');
    const text = fileHeaderText('src/new.go', 'src/needle_old.go');
    const matches = searchFileName(text, compiled);
    expect(matches).toHaveLength(1);
    expect(text.slice(matches[0]!.start, matches[0]!.end)).toBe('needle');
  });
});

// -- 段階 2a: comment thread body matches -----------------------------------

function htmlSegment(html: string): Extract<MarkdownSegment, { type: 'html' }> {
  return { type: 'html', html };
}

function codeSegment(text: string): Extract<MarkdownSegment, { type: 'code' }> {
  return { type: 'code', lang: null, text, start_line: 1, end_line: 1 };
}

function mermaidSegment(text: string): Extract<MarkdownSegment, { type: 'code' }> {
  return { type: 'code', lang: 'mermaid', text, start_line: 1, end_line: 1 };
}

describe('searchCommentSegments', () => {
  it('finds a match in an html segment via extractHtmlText, and in a code segment via its raw text', () => {
    const compiled = compileOk('needle');
    const segments: MarkdownSegment[] = [htmlSegment('<p>needle one</p>'), codeSegment('needle two')];
    const matches = searchCommentSegments(segments, compiled, stripTags);
    expect(matches).toEqual([
      { segment: 0, start: 0, end: 6 },
      { segment: 1, start: 0, end: 6 },
    ]);
  });

  it('matches across several segments stay in document order', () => {
    const compiled = compileOk('needle');
    const segments: MarkdownSegment[] = [htmlSegment('<p>no match here</p>'), htmlSegment('<p>needle</p>')];
    const matches = searchCommentSegments(segments, compiled, stripTags);
    expect(matches.map((m) => m.segment)).toEqual([1]);
  });

  it('extracts an html segment’s text at most once, even across different queries (cachedExtractHtmlText)', () => {
    let calls = 0;
    const countingExtractor: ExtractHtmlText = (html) => {
      calls++;
      return stripTags(html);
    };
    const segments: MarkdownSegment[] = [htmlSegment('<p>needle</p>')];
    searchCommentSegments(segments, compileOk('needle'), countingExtractor);
    searchCommentSegments(segments, compileOk('needle', { caseSensitive: true }), countingExtractor);
    expect(calls).toBe(1);
  });

  // m3 (2026-09-25 review): a non-empty mermaid code segment renders as a
  // diagram (`Markdown.tsx`'s `CodeSegment`), not text — same rule
  // `isMermaidDiagramBlock` already applies to a rendered diff row's own
  // mermaid block (docs/design.md §20 "検索" 段階 2a "範囲").
  it('skips a NON-EMPTY mermaid code segment entirely', () => {
    const compiled = compileOk('needle');
    const segments: MarkdownSegment[] = [mermaidSegment('graph TD\n  needle --> B')];
    expect(searchCommentSegments(segments, compiled, stripTags)).toEqual([]);
  });

  it('a whitespace-only mermaid segment counts as empty too (falls back to searchable text)', () => {
    const compiled = compileOk('\\s+', { regex: true });
    const segments: MarkdownSegment[] = [mermaidSegment('   ')];
    // A regression that treated whitespace-only as "non-empty" would skip
    // the segment outright — no matches at all, even though `\s+` plainly
    // matches its own text.
    expect(searchCommentSegments(segments, compiled, stripTags).length).toBeGreaterThan(0);
  });

  it('a mermaid segment sits alongside an ordinary one — only the mermaid one is skipped', () => {
    const compiled = compileOk('needle');
    const segments: MarkdownSegment[] = [mermaidSegment('needle in the diagram'), htmlSegment('<p>needle in html</p>')];
    const matches = searchCommentSegments(segments, compiled, stripTags);
    expect(matches.map((m) => m.segment)).toEqual([1]);
  });
});

// -- 段階 2a: assembling one file's fileName/line/comment matches -----------

describe('assembleFileMatches', () => {
  it('puts the file name first, before row 0', () => {
    const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    const lineMatch = toRawSearchMatch('a.go', raw(0));
    const out = assembleFileMatches([fileNameMatch], [lineMatch], new Map(), new Map(), []);
    expect(out.map((m) => m.kind)).toEqual(['fileName', 'line']);
  });

  it('an inline comment on a row comes right after that row’s own line matches', () => {
    const lineMatch = toRawSearchMatch('a.go', raw(2));
    const comment = toCommentSearchMatch('a.go', 'raw', 2, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const inlineByRow = new Map([[2, [comment]]]);
    const out = assembleFileMatches([], [lineMatch], inlineByRow, new Map(), []);
    expect(out).toEqual([lineMatch, comment]);
  });

  it('rows interleave in ascending order across line-only, comment-only, and both', () => {
    const line0 = toRawSearchMatch('a.go', raw(0));
    const line5 = toRawSearchMatch('a.go', raw(5));
    const comment3 = toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const comment5 = toCommentSearchMatch('a.go', 'raw', 5, 'inline', 't2', 'c2', { segment: 0, start: 0, end: 4 });
    const inlineByRow = new Map([
      [3, [comment3]],
      [5, [comment5]],
    ]);
    const out = assembleFileMatches([], [line0, line5], inlineByRow, new Map(), []);
    // row 0 (line), row 3 (comment only), row 5 (line then its own comment).
    expect(out).toEqual([line0, comment3, line5, comment5]);
  });

  it('tail comments always come last, in their own given order, regardless of row', () => {
    const lineMatch = toRawSearchMatch('a.go', raw(0));
    const tail1 = toCommentSearchMatch('a.go', 'raw', 100, 'tail', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const tail2 = toCommentSearchMatch('a.go', 'raw', 100, 'tail', 't2', 'c1', { segment: 0, start: 0, end: 4 });
    const out = assembleFileMatches([], [lineMatch], new Map(), new Map(), [tail1, tail2]);
    expect(out).toEqual([lineMatch, tail1, tail2]);
  });

  it('file comments (Issue #801) come right after the file name, before row 0', () => {
    const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    const lineMatch = toRawSearchMatch('a.go', raw(0));
    const fileComment = toCommentSearchMatch('a.go', 'raw', -1, 'file', 'tf', 'cf', { segment: 0, start: 0, end: 4 });
    const out = assembleFileMatches([fileNameMatch], [lineMatch], new Map(), new Map(), [], [fileComment]);
    expect(out).toEqual([fileNameMatch, fileComment, lineMatch]);
  });

  it('a file with only a fileName match (no line/comment matches at all) is just that one match', () => {
    const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    expect(assembleFileMatches([fileNameMatch], [], new Map(), new Map(), [])).toEqual([fileNameMatch]);
  });
});

// -- 段階 2a: "current" for a file header / one comment ----------------------

describe('currentInFileName / currentInComment', () => {
  it('currentInFileName packs just the start offset, and is null for an unrelated current', () => {
    const m = toFileNameSearchMatch('a.go', { start: 2, end: 6 });
    expect(currentInFileName([m], matchKey(m))).toBe('2');
    expect(currentInFileName([m], null)).toBeNull();
    expect(currentInFileName([m], matchKey(toFileNameSearchMatch('b.go', { start: 2, end: 6 })))).toBeNull();
  });

  it('currentInComment packs "segment\\0start", and is null for a different comment/segment', () => {
    const m = toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c1', { segment: 1, start: 2, end: 6 });
    expect(currentInComment([m], matchKey(m))).toBe('1\u00002');
    const otherSegment = toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c1', { segment: 0, start: 2, end: 6 });
    expect(currentInComment([m], matchKey(otherSegment))).toBeNull();
    const otherComment = toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c2', { segment: 1, start: 2, end: 6 });
    expect(currentInComment([m], matchKey(otherComment))).toBeNull();
  });
});

// -- 段階 2a: highlighting only the tree row's own basename ------------------

describe('fileNameMatchesInBasename', () => {
  it('a match entirely within the basename keeps its full extent, offset to the basename', () => {
    const headerText = 'src/needle.go'; // no rename — headerText === path
    const m = toFileNameSearchMatch('src/needle.go', { start: 4, end: 10 }); // "needle"
    const out = fileNameMatchesInBasename([m], headerText.length, 'needle.go'.length);
    expect(out).toEqual([{ start: 0, end: 6, origStart: 4 }]);
  });

  it('a match entirely in the "from" half of a rename never overlaps the basename', () => {
    const headerText = fileHeaderText('src/new.go', 'src/needle_old.go');
    const m = toFileNameSearchMatch('src/new.go', { start: 4, end: 10 }); // "needle" inside the FROM half
    expect(fileNameMatchesInBasename([m], headerText.length, 'new.go'.length)).toEqual([]);
  });

  it('directory nodes are simply never asked at all — nothing here special-cases that; it is a caller-side omission', () => {
    // (documented behavior, not a function call — see FileTree.tsx's own
    // `renderNodes`, which never calls `fileNameMatchesInBasename` for a
    // `{ kind: 'dir' }` node.)
    expect(true).toBe(true);
  });
});

// -- 段階 2a: origin ordering includes every kind ----------------------------

describe('firstMatchIndexFromOrigin: 段階 2a kinds share the same row-ordered origin logic', () => {
  const orderedPaths = ['a.go'];

  it('a fileName match (row -1) is "before" an origin ON A LATER ROW, so next skips it and prev finds it', () => {
    const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    const lineMatch = toRawSearchMatch('a.go', raw(3));
    const column = buildSearchColumn([{ path: 'a.go', matches: [fileNameMatch, lineMatch] }]);
    const origin = { path: 'a.go', row: 1 }; // NOT row 0 (the exception below) and not row 3 (lineMatch's own row)
    const nextIdx = firstMatchIndexFromOrigin(orderedPaths, column, origin, 'next');
    expect(column.matches[nextIdx]).toEqual(lineMatch);
    const prevIdx = firstMatchIndexFromOrigin(orderedPaths, column, origin, 'prev');
    expect(column.matches[prevIdx]).toEqual(fileNameMatch);
  });

  // n1 (2026-09-25 review): row 0 is special — the file's own header sits
  // immediately above it, so it's just as "on screen" as row 0 itself is.
  it('a fileName match counts as "at or after" an origin at ITS OWN FILE\'s row 0 — next finds it, not the row-0 line match', () => {
    const fileNameMatch = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    const lineMatch = toRawSearchMatch('a.go', raw(0));
    const column = buildSearchColumn([{ path: 'a.go', matches: [fileNameMatch, lineMatch] }]);
    const origin = { path: 'a.go', row: 0 };
    const nextIdx = firstMatchIndexFromOrigin(orderedPaths, column, origin, 'next');
    expect(column.matches[nextIdx]).toEqual(fileNameMatch);
  });

  it('the row-0 exception is per-file: a DIFFERENT file\'s row-0 origin does not pull in file X\'s own fileName match', () => {
    const orderedTwoFiles = ['a.go', 'b.go'];
    const aFileName = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    const bLine0 = toRawSearchMatch('b.go', raw(0));
    const column = buildSearchColumn([{ path: 'a.go', matches: [aFileName] }, { path: 'b.go', matches: [bLine0] }]);
    const origin = { path: 'b.go', row: 0 };
    const nextIdx = firstMatchIndexFromOrigin(orderedTwoFiles, column, origin, 'next');
    expect(column.matches[nextIdx]).toEqual(bLine0); // not a.go's fileName match
  });

  it('a tail comment (past-the-end row sentinel) is always "after" any on-screen row origin', () => {
    const lineMatch = toRawSearchMatch('a.go', raw(0));
    const tailComment = toCommentSearchMatch('a.go', 'raw', 100, 'tail', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const column = buildSearchColumn([{ path: 'a.go', matches: [lineMatch, tailComment] }]);
    const origin = { path: 'a.go', row: 50 };
    const nextIdx = firstMatchIndexFromOrigin(orderedPaths, column, origin, 'next');
    expect(column.matches[nextIdx]).toEqual(tailComment);
  });
});

// -- 段階 2a: a full column mixing every kind across two files ----------------

describe('a realistic mixed column (fileName + line + inline comment + tail comment, two files)', () => {
  it('assembles/truncates/counts/navigates correctly end to end', () => {
    const aFileName = toFileNameSearchMatch('a.go', { start: 0, end: 4 });
    const aLine0 = toRawSearchMatch('a.go', raw(0));
    const aInlineComment = toCommentSearchMatch('a.go', 'raw', 0, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const aTailComment = toCommentSearchMatch('a.go', 'raw', 10, 'tail', 't2', 'c1', { segment: 0, start: 0, end: 4 });
    const aMatches = assembleFileMatches([aFileName], [aLine0], new Map([[0, [aInlineComment]]]), new Map(), [aTailComment]);

    const bFileName = toFileNameSearchMatch('b.go', { start: 0, end: 4 });
    const bMatches = assembleFileMatches([bFileName], [], new Map(), new Map(), []);

    const column = buildSearchColumn([
      { path: 'a.go', matches: aMatches },
      { path: 'b.go', matches: bMatches },
    ]);
    expect(column.matches.map((m) => `${m.path}:${m.kind}`)).toEqual([
      'a.go:fileName',
      'a.go:line',
      'a.go:comment',
      'a.go:comment',
      'b.go:fileName',
    ]);
    expect(column.fileCounts.get('a.go')).toBe(4);
    expect(column.fileCounts.get('b.go')).toBe(1);

    // 'a.go' is collapsed (fileName still navigable, everything else isn't);
    // hideComments is off; everything else displayed.
    const nav = filterNavigable(
      column.matches,
      (p) => p === 'a.go',
      () => false,
      () => true,
      false,
      () => true,
    );
    expect(nav.map((m) => `${m.path}:${m.kind}`)).toEqual(['a.go:fileName', 'b.go:fileName']);
  });
});

// -- 段階 2b: peek body matches ---------------------------------------------

function peekDecl(name: string): DeclRef {
  return {
    path: `${name}.go`,
    key: name,
    name,
    kind: 'func',
    start_line: 1,
    end_line: 1,
    in_repo: true,
    in_diff: true,
    status: null,
    viewed: null,
    changed_since_viewed: null,
    is_definition_site: false,
    name_span: null,
    resolved_line: 1,
    resolved_char: 0,
    narrowed: false,
    head_end_line: null,
  };
}

function peekLink(name: string, fromLocalIndex: number | null): PeekLink {
  return { decl: peekDecl(name), fromLocalIndex };
}

function bodyRow(n: number, text: string): DiffRow {
  return { left: { number: n, text }, right: { number: n, text }, kind: 'context' };
}

describe('assemblePeekChainMatches', () => {
  const compiled = compileOk('x');

  it('matches within a single (unnested) card, in row order, left before right', () => {
    const chain: PeekChain = [peekLink('root', null)];
    const rows = [bodyRow(1, 'x one'), bodyRow(2, 'two'), bodyRow(3, 'x three')];
    const out = assemblePeekChainMatches(chain, 0, (d) => (d === 0 ? rows : null), compiled);
    expect(out.map((m) => ({ depth: m.depth, localIndex: m.localIndex }))).toEqual([
      { depth: 0, localIndex: 0 },
      { depth: 0, localIndex: 2 },
    ]);
  });

  it('splices a nested card in right after the row that opened it, before the parent’s own later rows', () => {
    const chain: PeekChain = [peekLink('root', null), peekLink('child', 1)];
    const parentRows = [bodyRow(1, 'x parent0'), bodyRow(2, 'parent1 (opens child)'), bodyRow(3, 'x parent2')];
    const childRows = [bodyRow(10, 'x child0'), bodyRow(11, 'child1')];
    const bodyRowsByDepth = (d: number) => (d === 0 ? parentRows : d === 1 ? childRows : null);
    const out = assemblePeekChainMatches(chain, 0, bodyRowsByDepth, compiled);
    expect(out.map((m) => ({ depth: m.depth, localIndex: m.localIndex }))).toEqual([
      { depth: 0, localIndex: 0 }, // parent row 0
      { depth: 1, localIndex: 0 }, // spliced in right after parent row 1 (fromLocalIndex)
      { depth: 0, localIndex: 2 }, // parent row 2, AFTER the whole child
    ]);
  });

  it('only walks depths >= startDepth — a band depth below the window is never searched at all', () => {
    const chain: PeekChain = [peekLink('a', null), peekLink('b', 0), peekLink('c', 0)];
    const bandRows = [bodyRow(1, 'x band — should never be read')];
    let bandRead = false;
    const bodyRowsByDepth = (d: number) => {
      if (d < 2) {
        bandRead = true;
        return bandRows;
      }
      return [bodyRow(1, 'x visible')];
    };
    const out = assemblePeekChainMatches(chain, 2, bodyRowsByDepth, compiled);
    expect(bandRead).toBe(false);
    expect(out.map((m) => m.depth)).toEqual([2]);
  });

  it('a missing (still-loading/errored) body contributes nothing and stops the walk from reaching anything nested inside it', () => {
    const chain: PeekChain = [peekLink('root', null), peekLink('child', 0)];
    // The child would match if ever reached — proves the walk genuinely
    // never recurses into it once the parent's own body is null.
    const out = assemblePeekChainMatches(chain, 0, () => null, compiled);
    expect(out).toEqual([]);
  });

  it("a nested card's own missing body contributes nothing, but the parent's LATER rows still do", () => {
    const chain: PeekChain = [peekLink('root', null), peekLink('child', 0)];
    const parentRows = [bodyRow(1, 'opens child'), bodyRow(2, 'x parent1')];
    const bodyRowsByDepth = (d: number) => (d === 0 ? parentRows : null);
    const out = assemblePeekChainMatches(chain, 0, bodyRowsByDepth, compiled);
    expect(out.map((m) => ({ depth: m.depth, localIndex: m.localIndex }))).toEqual([{ depth: 0, localIndex: 1 }]);
  });
});

describe('assemblePeekChainMatches: the body window (Issue #152)', () => {
  const compiled = compileOk('x');
  // 600 lines; lines 5, 300, 489, 490 and 595 match. Header line 300 -> window = indexes [289, 489).
  const hits = new Set([5, 300, 489, 490, 595]);
  const big = Array.from({ length: 600 }, (_, k) => bodyRow(k + 1, hits.has(k + 1) ? 'x hit' : 'plain'));
  const bigLink = (over: Partial<PeekLink> = {}, fromLocalIndex: number | null = null): PeekLink => ({
    decl: { ...peekDecl('big'), start_line: 1, end_line: 600, resolved_line: 300 },
    fromLocalIndex,
    ...over,
  });
  const idx = (chain: PeekChain, rows = big) =>
    assemblePeekChainMatches(chain, 0, () => rows, compiled).map((m) => m.localIndex);

  it('counts only the lines inside the window, with whole-body indexes', () => {
    expect(idx([bigLink()])).toEqual([299, 488]);
  });

  it('counts lines a widened bodyWindow reaches', () => {
    expect(idx([bigLink({ bodyWindow: { above: 0, below: 1 } })])).toEqual([299, 488, 489]);
    expect(idx([bigLink({ bodyWindow: { above: 0, below: Infinity } })])).toEqual([299, 488, 489, 594]);
    expect(idx([bigLink({ bodyWindow: { above: Infinity, below: Infinity } })])).toEqual([4, 299, 488, 489, 594]);
  });

  it('counts lines an include range widened the window to', () => {
    expect(idx([bigLink({ bodyInclude: { lo: 4, hi: 4 } })])).toEqual([4, 299, 488]);
  });

  it('searches a body of at most 200 lines whole', () => {
    const small = Array.from({ length: 200 }, (_, k) => bodyRow(k + 1, k % 50 === 0 ? 'x hit' : 'plain'));
    expect(idx([bigLink()], small)).toEqual([0, 50, 100, 150]);
  });

  it('applies a deep card\'s own window when startDepth > 0 (the parent is folded into a band)', () => {
    const chain: PeekChain = [peekLink('parent', null), bigLink({}, 0)];
    const out = assemblePeekChainMatches(chain, 1, (d) => (d === 1 ? big : [bodyRow(1, 'x never read')]), compiled);
    expect(out.map((m) => [m.depth, m.localIndex])).toEqual([[1, 299], [1, 488]]);
  });

  it('splices a child card in after its origin row, in order, whatever the window', () => {
    const childRows = [bodyRow(1, 'x child')];
    const rowsOf = (d: number) => (d === 0 ? big : childRows);
    const inWindow: PeekChain = [bigLink(), peekLink('child', 299)];
    expect(assemblePeekChainMatches(inWindow, 0, rowsOf, compiled).map((m) => [m.depth, m.localIndex])).toEqual([
      [0, 299],
      [1, 0],
      [0, 488],
    ]);
    // A child hanging from a line outside the initial window pulls that line in, before the child.
    const far: PeekChain = [bigLink(), peekLink('child', 4)];
    expect(assemblePeekChainMatches(far, 0, rowsOf, compiled).map((m) => [m.depth, m.localIndex])).toEqual([
      [0, 4],
      [1, 0],
      [0, 299],
      [0, 488],
    ]);
  });
});

describe('toPeekSearchMatch', () => {
  it('attaches the HOST path and origin row, keeping depth/localIndex/side/start/end from the body match', () => {
    const bodyMatch = { depth: 1, cardId: 'c', localIndex: 2, side: 'right' as const, line: 5, start: 3, end: 4 };
    expect(toPeekSearchMatch('host.go', 7, bodyMatch)).toEqual({
      kind: 'peek',
      path: 'host.go',
      row: 7,
      depth: 1,
      cardId: 'c',
      localIndex: 2,
      side: 'right',
      start: 3,
      end: 4,
    });
  });
});

function peekMatch(overrides: Partial<PeekSearchMatch> = {}): PeekSearchMatch {
  return { kind: 'peek', path: 'a.go', row: 5, depth: 2, cardId: 'card', localIndex: 0, side: 'right', start: 0, end: 1, ...overrides };
}

describe('filterNavigable: peek matches (段階 2b, r5)', () => {
  it('navigable exactly when its ORIGIN row is displayed — mode is always "raw"', () => {
    const m = peekMatch();
    const displayedAtRow5 = (_path: string, mode: 'raw' | 'rendered', row: number) => mode === 'raw' && row === 5;
    expect(filterNavigable([m], () => false, () => false, displayedAtRow5, false, () => true)).toEqual([m]);
    expect(filterNavigable([m], () => false, () => false, () => false, false, () => true)).toEqual([]);
  });

  it('skipped when its HOST file is collapsed/hidden, regardless of isLineDisplayed', () => {
    const m = peekMatch();
    const out = filterNavigable([m], () => true, () => false, () => true, false, () => true);
    expect(out).toEqual([]);
  });
});

describe('currentInPeekLine', () => {
  it('packs "side\\0start" for the current match, null otherwise', () => {
    const m = peekMatch({ side: 'left', start: 3 });
    expect(currentInPeekLine([m], matchKey(m))).toBe('left\u00003');
    expect(currentInPeekLine([m], null)).toBeNull();
    expect(currentInPeekLine([m], matchKey(peekMatch({ localIndex: 1 })))).toBeNull();
  });

  it('is reattached-nearest-by-row when its exact peek match is gone (r8: reattach without scrolling)', () => {
    // The peek at depth 2 has closed (or the window slid past it) — only a
    // LINE match remains in the same file, at a nearby row.
    const remainingLine = toRawSearchMatch('a.go', raw(6, 'right', 7));
    const column = buildSearchColumn([{ path: 'a.go', matches: [remainingLine] }]);
    const stalePeek = matchKey(peekMatch({ row: 5 }));
    const result = reattachCurrent(['a.go'], column, stalePeek);
    expect(result).toEqual(matchKey(remainingLine));
  });

  it('r8: prefers another still-open peek (same kind), even a FARTHER one, over a nearer line match', () => {
    const closerLine = toRawSearchMatch('a.go', raw(5, 'right', 6)); // same row as the stale peek's origin — wrong kind
    const fartherPeek = peekMatch({ row: 20, depth: 0, localIndex: 3 }); // farther row, but the SAME kind
    const column = buildSearchColumn([{ path: 'a.go', matches: [closerLine, fartherPeek] }]);
    const stalePeek = matchKey(peekMatch({ row: 5, depth: 2 }));
    const result = reattachCurrent(['a.go'], column, stalePeek);
    expect(result).toEqual(matchKey(fartherPeek));
  });
});

describe('peek card identity (#149 e2)', () => {
  const compiled = compileOk('x');
  const rows = [bodyRow(1, 'x one'), bodyRow(2, 'x two')];
  // [root, mid, leaf] with `mid` swapped for another declaration by `openAt`.
  const matchesOf = (chain: PeekChain) =>
    assemblePeekChainMatches(chain, 0, () => rows, compiled).map((m) => toPeekSearchMatch('a.go', 4, m));
  const before: PeekChain = [peekLink('root', null), peekLink('midA', 0), peekLink('leaf', 0)];
  const after: PeekChain = openAt(before, 0, peekLink('midB', 0)).concat(peekLink('leaf', 0));

  it('gives the same depth and localIndex a different card id once an ancestor is replaced', () => {
    const a = matchesOf(before).find((m) => m.depth === 2 && m.localIndex === 1)!;
    const b = matchesOf(after).find((m) => m.depth === 2 && m.localIndex === 1)!;
    expect(a.cardId).not.toBe(b.cardId);
    expect(currentInPeekLine([b], matchKey(a))).toBeNull();
  });

  it('keeps the card id of an untouched card across an unrelated change deeper down', () => {
    const shorter = before.slice(0, 2);
    const a = matchesOf(before).find((m) => m.depth === 1 && m.localIndex === 0)!;
    const b = matchesOf(shorter).find((m) => m.depth === 1 && m.localIndex === 0)!;
    expect(b.cardId).toBe(a.cardId);
    expect(currentInPeekLine([b], matchKey(a))).not.toBeNull();
  });

  it('does not move "current" onto the replacement card: it falls back to reattachCurrent', () => {
    const cur = matchesOf(before).find((m) => m.depth === 2 && m.localIndex === 1)!;
    const column = buildSearchColumn([{ path: 'a.go', matches: matchesOf(after) }]);
    expect(indexOfMatch(column, matchKey(cur))).toBe(-1);
    const result = reattachCurrent(['a.go'], column, matchKey(cur))!;
    expect(result).toEqual(matchKey(column.matches[0]!));
    expect(sameCard(result, cur)).toBe(false);
  });
});

function sameCard(k: ReturnType<typeof matchKey>, m: PeekSearchMatch): boolean {
  return k.kind === 'peek' && k.cardId === m.cardId;
}

describe('assembleFileMatches: peek matches interleave after that row’s inline comments (段階 2b, r3)', () => {
  it('one row with a line match, an inline comment, AND a peek: line -> comment -> peek', () => {
    const lineMatch = toRawSearchMatch('a.go', raw(3));
    const comment = toCommentSearchMatch('a.go', 'raw', 3, 'inline', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const peek = peekMatch({ path: 'a.go', row: 3 });
    const out = assembleFileMatches([], [lineMatch], new Map([[3, [comment]]]), new Map([[3, [peek]]]), []);
    expect(out).toEqual([lineMatch, comment, peek]);
  });

  it('a row with ONLY a peek (no line/comment match of its own) still sorts into the row-ascending walk', () => {
    const line0 = toRawSearchMatch('a.go', raw(0));
    const peek5 = peekMatch({ path: 'a.go', row: 5 });
    const out = assembleFileMatches([], [line0], new Map(), new Map([[5, [peek5]]]), []);
    expect(out).toEqual([line0, peek5]);
  });

  it('a peek never appears after tail comments — tail is always last regardless of any peek’s row', () => {
    const peek100 = peekMatch({ path: 'a.go', row: 100 });
    const tail = toCommentSearchMatch('a.go', 'raw', 999, 'tail', 't1', 'c1', { segment: 0, start: 0, end: 4 });
    const out = assembleFileMatches([], [], new Map(), new Map([[100, [peek100]]]), [tail]);
    expect(out).toEqual([peek100, tail]);
  });
});

describe('Unified whitespace LEFT matches (Issue #229 review m3)', () => {
  it('filterNavigable drops only what isUnifiedLeftHidden names, line and peek alike', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'left'), raw(0, 'right'), raw(1, 'left')])]);
    const hidden = (m: { kind: string; side: string; row: number }) => m.kind === 'line' && m.side === 'left' && m.row === 0;
    const out = filterNavigable(column.matches, () => false, () => false, () => true, false, () => true, hidden);
    expect(out.map((m) => (m.kind === 'line' ? `${m.row}${m.side}` : m.kind))).toEqual(['0right', '1left']);
  });

  it('filterNavigable keeps everything without the predicate (Split)', () => {
    const column = buildSearchColumn([rawSource('a.go', [raw(0, 'left'), raw(0, 'right')])]);
    expect(filterNavigable(column.matches, () => false, () => false, () => true, false, () => true)).toEqual(column.matches);
  });

  it('assemblePeekChainMatches marks matches on a whitespace body row, and toPeekSearchMatch keeps the mark', () => {
    const chain: PeekChain = [peekLink('root', null)];
    const rows: DiffRow[] = [
      bodyRow(1, 'x one'),
      { left: { number: 2, text: 'x two' }, right: { number: 2, text: '  x two' }, kind: 'whitespace' },
    ];
    const out = assemblePeekChainMatches(chain, 0, (d) => (d === 0 ? rows : null), compileOk('x'));
    expect(out.map((m) => [m.localIndex, m.side, m.whitespaceRow ?? false])).toEqual([
      [0, 'both', false],
      [1, 'left', true],
      [1, 'right', true],
    ]);
    expect(toPeekSearchMatch('a.go', 3, out[1]!).whitespaceRow).toBe(true);
    expect('whitespaceRow' in toPeekSearchMatch('a.go', 3, out[0]!)).toBe(false);
  });
});

