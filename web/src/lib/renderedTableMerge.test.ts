// Issue #229 d5 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに合成する"
// "表"): which two-block table rows merge into one table in the Unified
// layout, and how. The fixture is `unified/tables.md` of
// noi/serpiff-examples PR #27 — the server's own `/diffs` rows (text
// dropped) and `/rendered` rows for it. The columns that change (#252) use
// `unified-table-columns/tables.md` of noi/serpiff-examples
// (`demo/unified-table-columns-base` → `demo/unified-table-columns`), the same
// way (`fixtures/unifiedTableColumns.json`).

import { describe, expect, it } from 'vitest';

import type { DiffRow, RenderedBlock, RenderedRow, LineThread } from '../api/types';
import casesRaw from './fixtures/unifiedTableCases.json?raw';
import columnsRaw from './fixtures/unifiedTableColumns.json?raw';
import fixtureRaw from './fixtures/unifiedTables.json?raw';
import { mergedTableHtml, planTableMerge, type TableMergePlan } from './renderedTableMerge';
import { unifiedBlockMerge, unifiedRenderedUnitRef } from './unified';
import { isHiddenBaseOffset, renderedBaseHidden, renderedByUnitForLayout, renderedThreadUnitKeys } from './useSearch';

const fixture = JSON.parse(fixtureRaw) as { diffRows: DiffRow[]; renderedRows: RenderedRow[] };
const { diffRows, renderedRows } = fixture;

/** `plan.rows` as short strings — `b3` a base row, `h3` a head row, `h3=b2`
 * a row drawn once for base unit 2 and head unit 3. */
function layout(plan: TableMergePlan | null): string[] | null {
  if (!plan) return null;
  return plan.rows.map((r) => (r.side === 'left' ? `b${r.unit}` : r.twin === null ? `h${r.unit}` : `h${r.unit}=b${r.twin}`));
}

/** `plan.columns` as short strings — `01` base cell 0 is head cell 1, `-2` an
 * added column, `1-` a removed one. */
const cols = (p: TableMergePlan | null) => p?.columns.map((c) => `${c.base ?? '-'}${c.head ?? '-'}`).join(' ');

const htmlOf = (b: RenderedBlock | null) => (b?.type === 'html' ? b.html : '');

function plan(rowIndex: number) {
  return planTableMerge(renderedRows[rowIndex]!, diffRows);
}

describe('planTableMerge on unified/tables.md', () => {
  it('merges a cell change: the changed row as base then head, the rest once', () => {
    // #3 "Cell change": L10 → R10.
    expect(layout(plan(3))).toEqual(['h0=b0', 'h1=b1', 'b2', 'h2', 'h3=b3']);
  });

  it('merges an added row as a head-only row in place', () => {
    // #5 "Row added": R19 is new.
    expect(layout(plan(5))).toEqual(['h0=b0', 'h1=b1', 'h2=b2', 'h3']);
  });

  it('merges a removed row as a base-only row in place', () => {
    // #7 "Row removed": L25 is gone; the table also moved down one line.
    expect(layout(plan(7))).toEqual(['h0=b0', 'h1=b1', 'b2', 'h2=b3']);
    expect(plan(7)!.baseTwin).toEqual(
      new Map([
        [0, 0],
        [1, 1],
        [3, 2],
      ]),
    );
  });

  it('merges a table with an added column (#252): the changed rows as base then head', () => {
    // #9 "Column added": Weight is new; every line changed, the header row too.
    const p = plan(9)!;
    expect(layout(p)).toEqual(['h0=b0', 'b1', 'b2', 'b3', 'h1', 'h2', 'h3']);
    expect(cols(p)).toBe('00 11 22 -3');
    const row = renderedRows[9]!;
    const html = mergedTableHtml(htmlOf(row.base), htmlOf(row.head), p, row.base!.units.length, row.head!.units.length)!;
    expect(html.match(/data-merged-added=""/g)).toHaveLength(1);
    expect(html).toContain('<th data-sourcepos="30:26-30:33" data-merged-added="">Weight</th>');
    // A base row gets an empty cell for the added column; a head row its value.
    expect(html).toContain('<td data-sourcepos="32:11-32:14">10</td>\n<td data-merged-empty=""></td>\n</tr>');
    expect(html).toContain('<td data-sourcepos="34:16-34:18">8</td>\n</tr>');
  });

  it('merges an alignment-only change as the head table, every row once', () => {
    // #11 "Alignment only": only the delimiter line (no unit) changed.
    expect(layout(plan(11))).toEqual(['h0=b0', 'h1=b1', 'h2=b2']);
  });

  it('merges a long table with one changed row, and a table of wrapping cells', () => {
    // #19 "Long table": unit 11 (L75) changed.
    const long = layout(plan(19))!;
    expect(long).toHaveLength(22);
    expect(long.slice(10, 14)).toEqual(['h10=b10', 'b11', 'h11', 'h12=b12']);
    // #21 "Wrapping": L91 → R91.
    expect(layout(plan(21))).toEqual(['h0=b0', 'h1=b1', 'b2', 'h2']);
  });

  it('never merges non-table rows (paragraphs, headings)', () => {
    // #15/#17 "Around the table": the paragraphs above/below changed.
    expect(plan(15)).toBeNull();
    expect(plan(17)).toBeNull();
    expect(plan(0)).toBeNull();
  });
});

describe('planTableMerge — what else keeps two blocks', () => {
  const table = (header: string, rows: string[], from = 1): RenderedBlock => {
    const trs = [header, ...rows].map((cells, i) => {
      const line = i === 0 ? from : from + i + 1;
      return `<tr data-sourcepos="${line}:1-${line}:9">\n${cells}\n</tr>`;
    });
    const [h, ...b] = trs;
    return {
      type: 'html',
      html: `<table data-sourcepos="${from}:1-${from + rows.length + 1}:9">\n<thead>\n${h}\n</thead>\n<tbody>\n${b.join('\n')}\n</tbody>\n</table>\n`,
      start_line: from,
      end_line: from + rows.length + 1,
      units: [from, ...rows.map((_, i) => from + i + 2)].map((l) => ({ start_line: l, end_line: l })),
    };
  };
  const ctx = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: '' }, right: { number: n, text: '' } });
  const mod = (n: number): DiffRow => ({ kind: 'modified', left: { number: n, text: '' }, right: { number: n, text: '' } });

  it('keeps a table whose row has a different cell count than its header apart', () => {
    const base = table('<th>a</th><th>b</th>', ['<td>1</td>']);
    const head = table('<th>a</th><th>b</th>', ['<td>1</td><td>2</td>']);
    expect(planTableMerge({ base, head }, [ctx(1), ctx(2), mod(3)])).toBeNull();
  });

  it('keeps a table whose HTML doesn\'t split into one row per unit apart', () => {
    const base = table('<th>a</th>', ['<td>1</td>']);
    const nested = { ...base, html: htmlOf(base).replace('<td>1</td>', '<td><table><tr><td>x</td></tr></table></td>') };
    expect(planTableMerge({ base: nested, head: base }, [ctx(1), ctx(2), ctx(3)])).toBeNull();
    const code: RenderedBlock = { type: 'code', lang: null, text: 'x', start_line: 1, end_line: 3, first_line: 2, units: [{ start_line: 2, end_line: 2 }] };
    expect(planTableMerge({ base: code, head: base }, [ctx(1), ctx(2), ctx(3)])).toBeNull();
  });
});

describe('mergedTableHtml', () => {
  it('tags every row with its unit(s) and keeps the head header', () => {
    const row = renderedRows[7]!;
    const p = plan(7)!;
    const html = mergedTableHtml(htmlOf(row.base), htmlOf(row.head), p, row.base!.units.length, row.head!.units.length)!;
    const tags = [...html.matchAll(/<tr( data-merged-[^>]*?) data-sourcepos/g)].map((m) => m[1]!.trim());
    expect(tags).toEqual([
      'data-merged-right="0" data-merged-left="0"',
      'data-merged-right="1" data-merged-left="1"',
      'data-merged-left="2"',
      'data-merged-right="2" data-merged-left="3"',
    ]);
    expect(html.startsWith('<table')).toBe(true);
    expect(html).toContain('Waiting for stock');
    expect(html.match(/<thead>/g)).toHaveLength(1);
  });

  it('gives base rows the head table\'s alignment', () => {
    const base = '<table>\n<thead>\n<tr>\n<th>A</th>\n<th>B</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td>1</td>\n<td>2</td>\n</tr>\n</tbody>\n</table>\n';
    const head =
      '<table>\n<thead>\n<tr>\n<th align="left">A</th>\n<th align="right">B</th>\n</tr>\n</thead>\n<tbody>\n<tr>\n<td align="left">1</td>\n<td align="right">3</td>\n</tr>\n</tbody>\n</table>\n';
    const p: TableMergePlan = {
      kind: 'table',
      plainHead: new Set(),
      columns: [
        { base: 0, head: 0 },
        { base: 1, head: 1 },
      ],
      rows: [
        { side: 'right', unit: 0, twin: 0 },
        { side: 'left', unit: 1, twin: null },
        { side: 'right', unit: 1, twin: null },
      ],
      baseTwin: new Map([[0, 0]]),
    };
    const html = mergedTableHtml(base, head, p, 2, 2)!;
    expect(html).toContain('<tr data-merged-left="1">\n<td align="left">1</td>\n<td align="right">2</td>');
  });
});

describe('Unified re-keying through a merged table', () => {
  it('moves a base unit drawn once to its head twin, and leaves drawn base rows alone', () => {
    const ref = (rowIndex: number, unitIndex: number) => ({ rowIndex, side: 'left' as const, unitIndex });
    // #7 "Row removed": base unit 3 (L26) is drawn once as head unit 2.
    expect(unifiedRenderedUnitRef(ref(7, 3), renderedRows, diffRows)).toEqual({ rowIndex: 7, side: 'right', unitIndex: 2 });
    // …but the removed row (base unit 2) is drawn on its own.
    expect(unifiedRenderedUnitRef(ref(7, 2), renderedRows, diffRows)).toEqual(ref(7, 2));
    // #3's changed row is drawn on both sides.
    expect(unifiedRenderedUnitRef(ref(3, 2), renderedRows, diffRows)).toEqual(ref(3, 2));
    // #9 (a column added) merges, but every row changed: nothing is drawn once but the header.
    expect(unifiedRenderedUnitRef(ref(9, 1), renderedRows, diffRows)).toEqual(ref(9, 1));
    expect(unifiedRenderedUnitRef(ref(9, 0), renderedRows, diffRows)).toEqual({ rowIndex: 9, side: 'right', unitIndex: 0 });
    expect(unifiedBlockMerge(renderedRows[9]!, diffRows)).not.toBeNull();
  });

  it('gives useSearch the same keys (s6)', () => {
    const t = (id: string, side: 'left' | 'right') => ({ id, side }) as LineThread;
    const byUnit = new Map([
      ['7:left:3', [t('L', 'left')]],
      ['7:right:2', [t('R', 'right')]],
      ['7:left:2', [t('D', 'left')]],
    ]);
    const keys = renderedThreadUnitKeys(renderedByUnitForLayout(byUnit, renderedRows, diffRows, true));
    expect(keys.get('L')).toBe('7:right:2');
    expect(keys.get('R')).toBe('7:right:2');
    expect(keys.get('D')).toBe('7:left:2');
    const split = renderedThreadUnitKeys(renderedByUnitForLayout(byUnit, renderedRows, diffRows, false));
    expect(split.get('L')).toBe('7:left:3');
  });
});

describe('search leaves base matches of table rows drawn once out of the navigation (Unified)', () => {
  // Stand-in for the DOM parse: unit u's own text is [10u, 10u + 10).
  const fakeIndex = (block: RenderedBlock) => block.units.map((_, u) => ({ unit: u, start: u * 10, end: u * 10 + 10, local: 0 }));

  it('lists the drawn-once base rows of every merged table, nothing for two-block rows', () => {
    const hidden = renderedBaseHidden(renderedRows, diffRows, fakeIndex);
    expect([...hidden.keys()]).toEqual([3, 5, 7, 9, 11, 19, 21]);
    expect([...hidden.get(9)!.units]).toEqual([0]);
    // #7: base units 0, 1 and 3 are drawn as head rows; unit 2 (removed) isn't.
    expect([...hidden.get(7)!.units].sort()).toEqual([0, 1, 3]);
    expect(isHiddenBaseOffset(hidden.get(7)!, 35)).toBe(true);
    expect(isHiddenBaseOffset(hidden.get(7)!, 25)).toBe(false);
  });
});

describe('planTableMerge on more real server rows (d5 review)', () => {
  // `crates/core`'s `diff_text` + `render_blocks` + `pair_blocks` output for
  // the small base/head pairs named below.
  const cases = JSON.parse(casesRaw) as Record<string, { base: string; head: string; diffRows: DiffRow[]; renderedRows: RenderedRow[] }>;
  const planOf = (name: string) => {
    const c = cases[name]!;
    // Only `split` has two rows (the blank line splits head's table in two);
    // the plan is about the first one.
    expect(c.renderedRows).toHaveLength(name === 'split' ? 2 : 1);
    return planTableMerge(c.renderedRows[0]!, c.diffRows);
  };

  it('keeps a table a blank line split in two as two blocks (a1)', () => {
    // `| 1 |` / blank / `| 2 |`: base row `2` pairs with a head line that
    // isn't in this head table at all.
    // Since #249 a split pair is `modified`, and the second half is its own
    // `added` row.
    expect(cases.split!.renderedRows[0]!.status).toBe('modified');
    expect(cases.split!.renderedRows[1]!.status).toBe('added');
    expect(planOf('split')).toBeNull();
  });

  it('lays out a moved row as an added row and a removed row', () => {
    // 1 2 3 → 3 1 2: head `3` added on top, base `3` removed at the end.
    expect(layout(planOf('reorder'))).toEqual(['h0=b0', 'h1', 'h2=b1', 'h3=b2', 'b3']);
  });

  it('pairs rows with the same content by the line diff, not by text', () => {
    // x x y → x y x.
    expect(layout(planOf('dupes'))).toEqual(['h0=b0', 'h1=b1', 'h2', 'h3=b2', 'b3']);
  });

  it('draws a row whose indentation alone changed once, from head (b1)', () => {
    const p = planOf('indent')!;
    expect(layout(p)).toEqual(['h0=b0', 'h1=b1', 'h2=b2']);
    expect(p.baseTwin.get(1)).toBe(1);
  });
});

describe('the <tr> split refuses what it can\'t split safely', () => {
  const tbl = (cells: string[]): RenderedBlock => ({
    type: 'html',
    html: `<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n${cells.map((c) => `<tr>\n<td>${c}</td>\n</tr>`).join('\n')}\n</tbody>\n</table>\n`,
    start_line: 1,
    end_line: cells.length + 2,
    units: [1, ...cells.map((_, i) => i + 3)].map((l) => ({ start_line: l, end_line: l })),
  });
  const ctx = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: '' }, right: { number: n, text: '' } });
  const rowsCtx = [ctx(1), ctx(2), ctx(3), ctx(4)];

  it('merges the plain table', () => {
    expect(planTableMerge({ base: tbl(['1', '2']), head: tbl(['1', '2']) }, rowsCtx)).not.toBeNull();
  });

  it('refuses a "<tr" inside an attribute', () => {
    const odd = tbl(['<a title="<tr x>">1</a>', '2']);
    expect(planTableMerge({ base: odd, head: tbl(['1', '2']) }, rowsCtx)).toBeNull();
  });

  it('refuses hand-written table markup inside a cell', () => {
    const odd = tbl(['<table><tr><td>x</td></tr></table>', '2']);
    expect(planTableMerge({ base: tbl(['1', '2']), head: odd }, rowsCtx)).toBeNull();
    const stray = tbl(['1 </tr><tr> 1b', '2']);
    expect(planTableMerge({ base: stray, head: tbl(['1', '2']) }, rowsCtx)).toBeNull();
  });
});

describe('planTableMerge — columns that change (#252)', () => {
  const th = (t: string, align?: string) => `<th data-sourcepos="1:1-1:2"${align ? ` align="${align}"` : ''}>${t}</th>`;
  const td = (t: string, align?: string) => `<td data-sourcepos="3:1-3:2"${align ? ` align="${align}"` : ''}>${t}</td>`;
  /** A comrak-shaped table whose header is line 1 and body rows are lines 3…. */
  const tbl = (header: string[], rows: string[][]): RenderedBlock => {
    const tr = (line: number, cells: string[]) => `<tr data-sourcepos="${line}:1-${line}:9">\n${cells.join('\n')}\n</tr>`;
    const [h, ...b] = [tr(1, header), ...rows.map((r, i) => tr(i + 3, r))];
    return {
      type: 'html',
      html: `<table data-sourcepos="1:1-${rows.length + 2}:9">\n<thead>\n${h}\n</thead>\n<tbody>\n${b.join('\n')}\n</tbody>\n</table>\n`,
      start_line: 1,
      end_line: rows.length + 2,
      units: [1, ...rows.map((_, i) => i + 3)].map((l) => ({ start_line: l, end_line: l })),
    };
  };
  const side = (n: number) => ({ number: n, text: '' });
  const ctx = (n: number, h = n): DiffRow => ({ kind: 'context', left: side(n), right: side(h) });
  const mod = (n: number, h = n): DiffRow => ({ kind: 'modified', left: side(n), right: side(h) });
  const del = (n: number): DiffRow => ({ kind: 'removed', left: side(n), right: null });
  const add = (n: number): DiffRow => ({ kind: 'added', left: null, right: side(n) });
  const merged = (base: RenderedBlock, head: RenderedBlock, p: TableMergePlan) => mergedTableHtml(htmlOf(base), htmlOf(head), p, base.units.length, head.units.length)!;
  const textRows = (html: string) =>
    [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => `|${[...m[1]!.matchAll(/<t[hd]\b[^>]*>([^<]*)<\/t[hd]>/g)].map((c) => c[1]).join('|')}|`);

  const base2 = tbl([th('a'), th('b')], [[td('1'), td('2')]]);
  // The separator line (2) is no unit; the header row and body row changed.
  const changed = [mod(1), ctx(2), mod(3)];

  it('adds a column at the end', () => {
    const head = tbl([th('a'), th('b'), th('c')], [[td('1'), td('2'), td('3')]]);
    const p = planTableMerge({ base: base2, head }, changed)!;
    expect(cols(p)).toBe('00 11 -2');
    expect(layout(p)).toEqual(['h0=b0', 'b1', 'h1']);
    const html = merged(base2, head, p);
    expect(textRows(html)).toEqual(['|a|b|c|', '|1|2||', '|1|2|3|']);
    expect(html).toContain('<th data-sourcepos="1:1-1:2" data-merged-added="">c</th>');
    expect(html).toContain(
      '<tr data-merged-left="1" data-sourcepos="3:1-3:9">\n<td data-sourcepos="3:1-3:2">1</td>\n<td data-sourcepos="3:1-3:2">2</td>\n<td data-merged-empty=""></td>\n</tr>',
    );
  });

  it('inserts a column in the middle: base-less column between the matched ones', () => {
    const head = tbl([th('a'), th('x'), th('b')], [[td('1'), td('9'), td('2')]]);
    const p = planTableMerge({ base: base2, head }, changed)!;
    expect(cols(p)).toBe('00 -1 12');
    expect(textRows(merged(base2, head, p))).toEqual(['|a|x|b|', '|1||2|', '|1|9|2|']);
  });

  it('removes a column: its header cell comes from base, marked removed', () => {
    const head = tbl([th('a')], [[td('1')]]);
    const p = planTableMerge({ base: base2, head }, changed)!;
    expect(cols(p)).toBe('00 1-');
    const html = merged(base2, head, p);
    expect(html).toContain('<th data-sourcepos="1:1-1:2" data-merged-removed="">b</th>');
    expect(html).not.toContain('data-merged-added');
    expect(textRows(html)).toEqual(['|a|b|', '|1|2|', '|1||']);
  });

  it('draws a reordered column as a removed column plus an added one', () => {
    const base = tbl([th('a'), th('b'), th('c')], [[td('1'), td('2'), td('3')]]);
    const head = tbl([th('b'), th('c'), th('a')], [[td('2'), td('3'), td('1')]]);
    const p = planTableMerge({ base, head }, changed)!;
    // LCS b c: a is removed first, then a is added after c.
    expect(cols(p)).toBe('0- 10 21 -2');
    const html = merged(base, head, p);
    expect(html.match(/data-merged-removed=""/g)).toHaveLength(1);
    expect(html.match(/data-merged-added=""/g)).toHaveLength(1);
  });

  it("puts an added column's alignment (centre) on every cell of it", () => {
    const head = tbl([th('a'), th('b'), th('c', 'center')], [[td('1'), td('2'), td('3', 'center')]]);
    const p = planTableMerge({ base: base2, head }, changed)!;
    const html = merged(base2, head, p);
    expect(html).toContain('<th data-sourcepos="1:1-1:2" data-merged-added="" align="center">c</th>');
    expect(html).toContain('<td data-merged-empty="" align="center"></td>');
    expect(html).toContain('<td data-sourcepos="3:1-3:2" align="center">3</td>');
  });

  it("takes a removed column's alignment from base and a common column's from head", () => {
    const base = tbl([th('a', 'left'), th('b', 'right')], [[td('1', 'left'), td('2', 'right')]]);
    const head = tbl([th('a', 'center')], [[td('1', 'center')]]);
    const html = merged(base, head, planTableMerge({ base, head }, changed)!);
    expect(html).toContain('<td data-sourcepos="3:1-3:2" align="center">1</td>\n<td data-sourcepos="3:1-3:2" align="right">2</td>');
  });

  it('merges a column added together with an added and a removed row', () => {
    const base = tbl(
      [th('a'), th('b')],
      [
        [td('1'), td('2')],
        [td('3'), td('4')],
      ],
    );
    const head = tbl(
      [th('a'), th('b'), th('c')],
      [
        [td('1'), td('2'), td('x')],
        [td('5'), td('6'), td('y')],
      ],
    );
    // base L3 modified into R3; base L4 removed, head R4 added.
    const p = planTableMerge({ base, head }, [mod(1), ctx(2), mod(3), del(4), add(4)])!;
    expect(layout(p)).toEqual(['h0=b0', 'b1', 'b2', 'h1', 'h2']);
    expect(cols(p)).toBe('00 11 -2');
  });

  it('keeps two blocks when a heading was renamed', () => {
    const head = tbl([th('a'), th('B')], [[td('1'), td('2')]]);
    expect(planTableMerge({ base: base2, head }, changed)).toBeNull();
  });

  it('keeps two blocks when a column was removed and another added in the same gap', () => {
    const base = tbl([th('a'), th('b'), th('c')], [[td('1'), td('2'), td('3')]]);
    const head = tbl([th('a'), th('x'), th('c')], [[td('1'), td('9'), td('3')]]);
    expect(planTableMerge({ base, head }, changed)).toBeNull();
    // …but removing one and adding another in different gaps is fine.
    const head2 = tbl([th('b'), th('c'), th('x')], [[td('2'), td('3'), td('9')]]);
    expect(cols(planTableMerge({ base, head: head2 }, changed))).toBe('0- 10 21 -2');
  });

  it('keeps two blocks when the first heading was renamed (the gap before the first match)', () => {
    const head = tbl([th('A'), th('b')], [[td('1'), td('2')]]);
    expect(planTableMerge({ base: base2, head }, changed)).toBeNull();
  });

  it('merges when the header rows are one-sided (removed and added, not paired)', () => {
    const head = tbl([th('a'), th('b'), th('c')], [[td('1'), td('2'), td('3')]]);
    const p = planTableMerge({ base: base2, head }, [del(1), add(1), ctx(2), mod(3)])!;
    expect(cols(p)).toBe('00 11 -2');
    expect(layout(p)).toEqual(['h0=b0', 'b1', 'h1']);
  });

  it('ignores the data-sourcepos of inline elements in a heading (a hand-written table)', () => {
    const code = (pos: string) => `<th data-sourcepos="1:1-1:2"><code data-sourcepos="${pos}">a</code></th>`;
    const base = tbl([code('1:2-1:4'), th('b')], [[td('1'), td('2')]]);
    const head = tbl([code('1:3-1:5'), th('b'), th('c')], [[td('1'), td('2'), td('3')]]);
    expect(cols(planTableMerge({ base, head }, changed))).toBe('00 11 -2');
  });

  it('keeps two blocks when a heading appears twice and the columns changed', () => {
    const base = tbl([th('a'), th('a')], [[td('1'), td('2')]]);
    const head = tbl([th('a'), th('a'), th('b')], [[td('1'), td('2'), td('3')]]);
    expect(planTableMerge({ base, head }, changed)).toBeNull();
    const empty = tbl([th('')], [[td('1')]]);
    expect(planTableMerge({ base: empty, head: tbl([th(''), th(''), th('b')], [[td('1'), td(''), td('3')]]) }, changed)).toBeNull();
  });

  it('matches repeated and empty headings by position when both sides have the same ones', () => {
    const base = tbl([th('a'), th('a'), th('')], [[td('1'), td('2'), td('3')]]);
    const head = tbl([th('a'), th('a'), th('')], [[td('1'), td('2'), td('4')]]);
    const p = planTableMerge({ base, head }, [ctx(1), ctx(2), mod(3)])!;
    expect(cols(p)).toBe('00 11 22');
    expect(layout(p)).toEqual(['h0=b0', 'b1', 'h1']);
  });

  it('merges when only the source spacing of a heading changed (header row modified)', () => {
    const baseT = tbl([`<th data-sourcepos="1:2-1:3">a</th>`, th('b')], [[td('1'), td('2')]]);
    const headT = tbl([`<th data-sourcepos="1:3-1:4">a</th>`, th('b')], [[td('1'), td('2')]]);
    const p = planTableMerge({ base: baseT, head: headT }, [mod(1), ctx(2), ctx(3)])!;
    expect(cols(p)).toBe('00 11');
    expect(layout(p)).toEqual(['h0=b0', 'h1=b1']);
  });

  it('keeps two blocks when the header row is paired with a body row', () => {
    const base = tbl([th('a'), th('b')], [[td('1'), td('2')]]);
    // Base's header line pairs with head's first body line. (The body scan's
    // "pairs cross" refuses this too; the explicit guard says it outright.)
    const head = tbl([th('a'), th('b')], [[td('a'), td('b')], [td('1'), td('2')]]);
    expect(planTableMerge({ base, head }, [mod(1, 3), ctx(3, 4)])).toBeNull();
    // Head's header line pairs with a base body line.
    expect(planTableMerge({ base: head, head: base }, [mod(3, 1), ctx(4, 3)])).toBeNull();
  });

  it('keeps two blocks when a row drawn once would show different cells (a7)', () => {
    // The body line is context, but a column was inserted before its value.
    const head = tbl([th('x'), th('a'), th('b')], [[td('9'), td('1'), td('2')]]);
    expect(planTableMerge({ base: base2, head }, [mod(1), ctx(2), ctx(3)])).toBeNull();
    // A row whose added cell is empty is the same row: drawn once.
    const head2 = tbl([th('x'), th('a'), th('b')], [[td(''), td('1'), td('2')]]);
    const p = planTableMerge({ base: base2, head: head2 }, [mod(1), ctx(2), ctx(3)])!;
    expect(layout(p)).toEqual(['h0=b0', 'h1=b1']);
    // A removed column with a value in a context row.
    const head3 = tbl([th('a')], [[td('1')]]);
    expect(planTableMerge({ base: base2, head: head3 }, [mod(1), ctx(2), ctx(3)])).toBeNull();
  });

  it('leaves a table whose columns are the same positions as before (no empty cells or marks)', () => {
    const head = tbl([th('a', 'right'), th('b')], [[td('1', 'right'), td('3')]]);
    const p = planTableMerge({ base: base2, head }, [ctx(1), ctx(2), mod(3)])!;
    const html = merged(base2, head, p);
    expect(html).not.toContain('data-merged-empty');
    expect(html).not.toContain('data-merged-added');
    expect(html).not.toContain('data-merged-removed');
  });
});

describe('planTableMerge on unified-table-columns/tables.md (#252)', () => {
  const columnsFixture = JSON.parse(columnsRaw) as { diffRows: DiffRow[]; renderedRows: RenderedRow[] };
  const planAt = (rowIndex: number) => planTableMerge(columnsFixture.renderedRows[rowIndex]!, columnsFixture.diffRows);

  it('merges a column added at the end, in the middle, removed, and reordered (c1–c4)', () => {
    expect(cols(planAt(2))).toBe('00 11 -2');
    expect(cols(planAt(4))).toBe('00 -1 12');
    expect(cols(planAt(6))).toBe('00 1- 21');
    expect(cols(planAt(8))).toBe('00 1- 21 -2');
  });

  it('draws the added column\'s empty cells with its alignment (c5)', () => {
    const row = columnsFixture.renderedRows[10]!;
    const p = planAt(10)!;
    expect(cols(p)).toBe('00 -1 12');
    const html = mergedTableHtml(htmlOf(row.base), htmlOf(row.head), p, row.base!.units.length, row.head!.units.length)!;
    expect(html).toMatch(/<th [^>]*data-merged-added="" align="center">/);
    expect(html).toContain('<td data-merged-empty="" align="center"></td>');
    expect(html.match(/data-merged-added=""/g)).toHaveLength(1);
  });

  it('merges a column added with rows added and removed (c6)', () => {
    expect(layout(planAt(12))).toEqual(['h0=b0', 'b1', 'b2', 'b3', 'h1', 'h2', 'h3']);
    expect(cols(planAt(12))).toBe('00 11 -2');
  });

  it('keeps two blocks for a rename, a removed + an added column in one gap, and a duplicated heading (c7–c9)', () => {
    expect(planAt(14)).toBeNull();
    expect(planAt(16)).toBeNull();
    expect(planAt(18)).toBeNull();
  });

  it('matches the same headings by position, and merges (c10–c12)', () => {
    expect(cols(planAt(20))).toBe('00 11');
    expect(layout(planAt(20))).toEqual(['h0=b0', 'h1=b1', 'h2=b2']);
    expect(cols(planAt(22))).toBe('00 11 -2');
    // c12: `<code>` / `<strong>` headings whose inline data-sourcepos differ.
    expect(cols(planAt(24))).toBe('00 11');
    expect(layout(planAt(24))).toEqual(['h0=b0', 'h1=b1', 'h2=b2']);
  });
});
