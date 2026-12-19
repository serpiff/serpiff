// Issue #229 d5 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに合成する"
// "表"): in the Unified layout, a two-block rendered row whose blocks are
// both tables is drawn as ONE table — its rows (units) paired through the
// raw line diff and laid out the way raw's Unified layout lays out lines.
// Since #252 the tables' columns may differ: the header cells are matched
// (identical by position, else by their longest common subsequence) and the
// merged table has the union of both sides' columns, a side's missing cell
// drawn empty. This module is the pure half: whether a row can merge, which
// table rows go where, and the merged HTML (string work over the server's
// own sanitized, regularly shaped table HTML — never a parse).
// `RenderedDiff.tsx` draws it; `lib/unified.ts` and `lib/useSearch.ts` use
// the plan to know which base rows aren't drawn.

import type { DiffRow, DiffSide, RenderedBlock, RenderedRow } from '../api/types';
import { changedUnits } from './renderedComments';

/** One `<tr>` of the merged table, in drawing order. `side`/`unit` is the
 * block and unit it's copied from; `twin` (only on a head row) is the base
 * unit drawn as this same row — an unchanged table row is drawn once, from
 * head, and its base unit lives here. */
export interface MergedTableRow {
  side: DiffSide;
  unit: number;
  twin: number | null;
}

/** One column of the merged table: which cell (0-based) of each side's rows
 * it is. `null` on a side means that side doesn't have the column (a
 * removed column has no head cell, an added one no base cell). */
export interface MergedTableColumn {
  base: number | null;
  head: number | null;
}

/** How a two-block table row is drawn as one table. `rows[0]` is always the
 * header row (drawn once, from head); the rest go in `<tbody>`. `columns`
 * is the merged table's column order (#252). `baseTwin` maps a base unit
 * that isn't drawn on its own to the head unit drawn in its place. */
export interface TableMergePlan {
  kind: 'table';
  rows: MergedTableRow[];
  columns: MergedTableColumn[];
  baseTwin: Map<number, number>;
  /** Head units drawn untinted though they're changed units — a table's
   * header row when it isn't the same row on both sides (#252; see also
   * `lib/renderedListMerge.ts`'s number-only list items). */
  plainHead: Set<number>;
}

const TABLE_OPEN_RE = /^\s*<table\b[^>]*>/;
const TR_RE = /<tr\b[^>]*>[\s\S]*?<\/tr>/g;
const CELL_RE = /<t([hd])\b[^>]*>[\s\S]*?<\/t\1>/g;
const ALIGN_ATTR_RE = /\salign="[^"]*"/;
// Only inside a tag — a `data-sourcepos="…"` typed in the text stays.
const SOURCEPOS_ATTR_RE = /(<[^>]*?)\sdata-sourcepos="[^"]*"/g;
const CLOSE_TAG_LENGTH = '</th>'.length; // `</td>` is as long

/** The `<tr>…</tr>` strings of a table block's HTML, in document order, or
 * `null` unless `html` is exactly one `<table>` whose rows are this block's
 * units one for one (anything else — a nested table in a cell, stray
 * markup — isn't split). */
function tableRows(html: string, unitCount: number): string[] | null {
  if (!TABLE_OPEN_RE.test(html)) return null;
  if ((html.match(/<table\b/g) ?? []).length !== 1) return null;
  if (!html.trimEnd().endsWith('</table>')) return null;
  const rows = html.match(TR_RE) ?? [];
  if (rows.length === 0 || rows.length !== unitCount) return null;
  if ((html.match(/<tr\b/g) ?? []).length !== rows.length) return null;
  return rows;
}

/** One `<th>` / `<td>` of a row. `inner` is what's inside the tag with the
 * `data-sourcepos` of the inline elements removed (it's the cell's content
 * for comparison); `align` is the cell's own `align` value. */
interface Cell {
  html: string;
  inner: string;
  align: string | null;
}

/** The cells of one `<tr>`. comrak pads a short row with empty `<td>`s and
 * drops extra cells, so every row of a table has as many cells as its header. */
function rowCells(tr: string): Cell[] {
  return (tr.match(CELL_RE) ?? []).map((html) => {
    const open = /^<t[hd]\b[^>]*>/.exec(html)![0];
    return {
      html,
      inner: html.slice(open.length, html.length - CLOSE_TAG_LENGTH).replace(SOURCEPOS_ATTR_RE, '$1'),
      align: /\salign="([^"]*)"/.exec(open)?.[1] ?? null,
    };
  });
}

/** Longest common subsequence of two key lists, as matched index pairs. */
function lcsPairs(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const t: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i]![j] = a[i] === b[j] ? t[i + 1]![j + 1]! + 1 : Math.max(t[i + 1]![j]!, t[i]![j + 1]!);
    }
  }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push([i++, j++]);
    } else if (t[i + 1]![j]! >= t[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

/** The merged table's columns from the two header rows (#252), or `null`
 * when they can't be matched safely: keys (the header cell's content
 * without `data-sourcepos`) in the same order match by position; otherwise
 * a key that appears twice on either side leaves the match undecided, and a
 * gap between matched columns holding both a base-only column and a
 * head-only column with keys the other side lacks might be a rename. */
function planColumns(baseKeys: readonly string[], headKeys: readonly string[]): MergedTableColumn[] | null {
  if (baseKeys.length === headKeys.length && baseKeys.every((k, i) => k === headKeys[i])) {
    return baseKeys.map((_, i) => ({ base: i, head: i }));
  }
  if (new Set(baseKeys).size !== baseKeys.length || new Set(headKeys).size !== headKeys.length) return null;
  const baseSet = new Set(baseKeys);
  const headSet = new Set(headKeys);
  const columns: MergedTableColumn[] = [];
  let b = 0;
  let h = 0;
  // Each gap, then the matched column ending it; a final pass after the last match.
  for (const [mb, mh] of [...lcsPairs(baseKeys, headKeys), [baseKeys.length, headKeys.length] as [number, number]]) {
    let baseOnlyNew = false;
    let headOnlyNew = false;
    for (; b < mb; b++) {
      baseOnlyNew ||= !headSet.has(baseKeys[b]!);
      columns.push({ base: b, head: null });
    }
    for (; h < mh; h++) {
      headOnlyNew ||= !baseSet.has(headKeys[h]!);
      columns.push({ base: null, head: h });
    }
    if (baseOnlyNew && headOnlyNew) return null;
    if (mb < baseKeys.length) columns.push({ base: mb, head: mh });
    b = mb + 1;
    h = mh + 1;
  }
  return columns;
}

/** base line → { head line, changed } for every row of the raw diff that
 * pairs a base line with a head line (context / modified / whitespace).
 * `changed` is `modified` only — a `whitespace` pair (the line's
 * indentation alone changed, d5 review b1) renders the same table row, so
 * it's drawn once like a context pair, the same way raw's Unified layout
 * draws a whitespace row as its one head line. */
export function linePairs(diffRows: readonly DiffRow[]): { byBase: Map<number, { head: number; changed: boolean }>; byHead: Map<number, number> } {
  const byBase = new Map<number, { head: number; changed: boolean }>();
  const byHead = new Map<number, number>();
  for (const r of diffRows) {
    if (r.left && r.right) {
      byBase.set(r.left.number, { head: r.right.number, changed: r.kind === 'modified' });
      byHead.set(r.right.number, r.left.number);
    }
  }
  return { byBase, byHead };
}

export function unitOfLine(block: RenderedBlock, line: number): number | null {
  const i = block.units.findIndex((u) => line >= u.start_line && line <= u.end_line);
  return i === -1 ? null : i;
}

function unitLineCount(block: RenderedBlock, unit: number): number {
  const u = block.units[unit]!;
  return u.end_line - u.start_line + 1;
}

/**
 * Whether `row` (drawn as two blocks in Unified) merges into one table, and
 * how — `null` when it doesn't (then it stays two blocks):
 *
 * - both blocks are `html` tables that split into one `<tr>` per unit, every
 *   row with as many cells as its table's header;
 * - the header rows' cells match into columns (#252, `planColumns`: by
 *   position when the headers are the same, else by longest common
 *   subsequence; a duplicated header or a possible rename keeps two
 *   blocks). The merged table has the union of both sides' columns, so a
 *   changed column count merges too; alignment comes from head (base for a
 *   removed column);
 * - the header row (unit 0) isn't paired with a body row of the other side
 *   (header rows may be paired with each other or not — drawn once from
 *   head either way);
 * - every other unit pairs with at most one unit on the other side, in
 *   order (`pair_blocks`' one-to-one pairing through corresponding lines,
 *   per table row).
 *
 * Laid out like raw's Unified lines: a pair whose lines are all context (or
 * whitespace-only, see `linePairs`) is drawn once (head, `twin` = its base
 * unit); a run of changed pairs and one-sided rows draws its base rows
 * first, then its head rows. Also `null` when a line of either table is
 * paired with a line outside the other one, a one-sided row isn't a
 * changed unit of its side, or — with the columns changed — a row drawn
 * once would show a different cell value on its base side (the source line
 * is the same but a column was added / removed / moved under it).
 */
export function planTableMerge(row: Pick<RenderedRow, 'base' | 'head'>, diffRows: readonly DiffRow[]): TableMergePlan | null {
  const { base, head } = row;
  if (!base || !head || base.type !== 'html' || head.type !== 'html') return null;
  const baseTrs = tableRows(base.html, base.units.length);
  const headTrs = tableRows(head.html, head.units.length);
  if (!baseTrs || !headTrs) return null;
  const baseCells = baseTrs.map(rowCells);
  const headCells = headTrs.map(rowCells);
  if (baseCells.some((c) => c.length !== baseCells[0]!.length) || headCells.some((c) => c.length !== headCells[0]!.length)) return null;
  const columns = planColumns(baseCells[0]!.map((c) => c.inner), headCells[0]!.map((c) => c.inner));
  if (!columns) return null;

  // Pair base units with head units through the paired lines. A line of one
  // table paired with a line OUTSIDE the other table (d5 review a1: a blank
  // line splitting the head table in two leaves the base rows after it
  // paired with lines of a block `pair_blocks` didn't put on this row) makes
  // the two tables not one table's two versions — no merge (drawn as two
  // blocks, which shows everything).
  const { byBase: pairs, byHead } = linePairs(diffRows);
  for (const u of head.units) {
    for (let line = u.start_line; line <= u.end_line; line++) {
      const baseLine = byHead.get(line);
      if (baseLine !== undefined && unitOfLine(base, baseLine) === null) return null;
    }
  }
  const headOfBase = new Map<number, number>();
  const baseOfHead = new Map<number, number>();
  const contextLines = new Map<string, number>(); // "b:h" → context lines linking them
  for (let b = 0; b < base.units.length; b++) {
    const u = base.units[b]!;
    for (let line = u.start_line; line <= u.end_line; line++) {
      const p = pairs.get(line);
      if (!p) continue;
      const h = unitOfLine(head, p.head);
      if (h === null) return null; // Paired outside the head table — see above.
      const prevH = headOfBase.get(b);
      const prevB = baseOfHead.get(h);
      if ((prevH !== undefined && prevH !== h) || (prevB !== undefined && prevB !== b)) return null; // Not one to one.
      headOfBase.set(b, h);
      baseOfHead.set(h, b);
      if (!p.changed) contextLines.set(`${b}:${h}`, (contextLines.get(`${b}:${h}`) ?? 0) + 1);
    }
  }
  const same = (b: number, h: number) => {
    const n = contextLines.get(`${b}:${h}`) ?? 0;
    return n === unitLineCount(base, b) && n === unitLineCount(head, h);
  };
  // The header row may change (a column change makes it `modified`), but it
  // can't be the same row as a body row of the other side.
  // (The loop below would refuse the crossing pairs too; this says it outright.)
  if ((headOfBase.get(0) ?? 0) !== 0 || (baseOfHead.get(0) ?? 0) !== 0) return null;
  // With the columns changed, a row drawn once (its lines are context) can
  // still differ cell by cell — the source line is the same while a column
  // was added, removed or moved under it.
  const columnsChanged = columns.some((c) => c.base !== c.head);
  const sameCells = (b: number, h: number) =>
    !columnsChanged || columns.every((c) => (c.base === null ? '' : baseCells[b]![c.base]!.inner) === (c.head === null ? '' : headCells[h]![c.head]!.inner));

  // A second guard (d5 review a1): a row drawn on one side only is drawn
  // tinted as a change — so it must BE one (`changedUnits`); anything else
  // means the pairing above missed something, and two blocks are safer.
  const baseChanged = changedUnits(base, 'left', diffRows);
  const headChanged = changedUnits(head, 'right', diffRows);

  const rows: MergedTableRow[] = [{ side: 'right', unit: 0, twin: 0 }];
  const baseTwin = new Map<number, number>([[0, 0]]);
  let runBase: number[] = [];
  let runHead: number[] = [];
  const flush = () => {
    for (const unit of runBase) rows.push({ side: 'left', unit, twin: null });
    for (const unit of runHead) rows.push({ side: 'right', unit, twin: null });
    runBase = [];
    runHead = [];
  };
  let b = 1;
  let h = 1;
  while (b < base.units.length || h < head.units.length) {
    const hb = b < base.units.length ? headOfBase.get(b) : undefined;
    const bh = h < head.units.length ? baseOfHead.get(h) : undefined;
    if (b < base.units.length && hb === undefined) {
      if (!baseChanged.has(b)) return null;
      runBase.push(b++);
    } else if (h < head.units.length && bh === undefined) {
      if (!headChanged.has(h)) return null;
      runHead.push(h++);
    } else if (hb === h && bh === b) {
      if (same(b, h)) {
        if (!sameCells(b, h)) return null;
        flush();
        rows.push({ side: 'right', unit: h, twin: b });
        baseTwin.set(b, h);
      } else {
        runBase.push(b);
        runHead.push(h);
      }
      b++;
      h++;
    } else {
      return null; // Pairs cross — not in order.
    }
  }
  flush();
  // #252: a header row that isn't drawn once from a context pair (its cells
  // changed) isn't tinted or word-compared as a whole row — only its changed
  // columns' cells are coloured (CSS `data-merged-removed` / `-added`). This
  // also covers a positional match whose header only changed in the source's
  // spacing, which looks the same.
  const plainHead = same(0, 0) ? new Set<number>() : new Set([0]);
  return { kind: 'table', rows, columns, baseTwin, plainHead };
}

/** `tr` with `name="value"` attributes added to its opening tag. */
function withAttrs(tr: string, attrs: Record<string, string>): string {
  const extra = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${v}"`)
    .join('');
  return tr.replace(/^<tr\b/, `<tr${extra}`);
}

/** `cell` with its `align` set (or removed) and `attrs` added to its tag. */
function styledCell(cell: Cell, align: string | null, attrs = ''): string {
  const open = /^<t[hd]\b[^>]*>/.exec(cell.html)![0];
  const bare = open.replace(ALIGN_ATTR_RE, '').replace(/>$/, '');
  const alignAttr = align === null ? '' : ` align="${align}"`;
  return `${bare}${attrs}${alignAttr}>${cell.html.slice(open.length)}`;
}

/** The empty cell drawn where a side has no such column (`data-merged-empty`
 * is how the renderer styles it and keeps it out of search). */
function emptyCell(align: string | null): string {
  return `<td data-merged-empty=""${align === null ? '' : ` align="${align}"`}></td>`;
}

/**
 * The merged table's HTML, from each side's table HTML (already URL-
 * rewritten for its own side, or the server's as is) and `plan`. Every row
 * is tagged with the unit(s) it stands for — `data-merged-left="u"` for a
 * base unit, `data-merged-right="u"` for a head unit (a row drawn once has
 * both) — which is how `RenderedDiff.tsx` finds a unit's element (the
 * `data-sourcepos` lines of the two sides can collide). `null` when either
 * side no longer splits into `plan`'s rows.
 */
export function mergedTableHtml(baseHtml: string, headHtml: string, plan: TableMergePlan, baseUnits: number, headUnits: number): string | null {
  const baseTrs = tableRows(baseHtml, baseUnits);
  const headTrs = tableRows(headHtml, headUnits);
  const open = TABLE_OPEN_RE.exec(headHtml)?.[0].trim();
  if (!baseTrs || !headTrs || !open) return null;
  const baseCells = baseTrs.map(rowCells);
  const headCells = headTrs.map(rowCells);
  const { columns } = plan;
  if (columns.some((c) => (c.base !== null && c.base >= baseCells[0]!.length) || (c.head !== null && c.head >= headCells[0]!.length))) return null;
  const aligns = columns.map((c) => (c.head !== null ? headCells[0]![c.head]!.align : baseCells[0]![c.base!]!.align));
  /** `tr` with its cells replaced by `cells` (its opening tag stays). */
  const withCells = (tr: string, cells: string[]) => `${/^<tr\b[^>]*>/.exec(tr)![0]}\n${cells.join('\n')}\n</tr>`;
  const trs = plan.rows.map((r) => {
    if (r.side === 'right') {
      const attrs: Record<string, string> = { 'data-merged-right': String(r.unit) };
      if (r.twin !== null) attrs['data-merged-left'] = String(r.twin);
      const cells = columns.map((c, i) => {
        if (c.head !== null) {
          const cell = headCells[r.unit]![c.head]!;
          return styledCell(cell, aligns[i]!, r.unit === 0 && c.base === null ? ' data-merged-added=""' : '');
        }
        // A removed column: the header row shows base's header cell.
        return r.unit === 0 ? styledCell(baseCells[0]![c.base!]!, aligns[i]!, ' data-merged-removed=""') : emptyCell(aligns[i]!);
      });
      return withAttrs(withCells(headTrs[r.unit]!, cells), attrs);
    }
    const cells = columns.map((c, i) => (c.base !== null ? styledCell(baseCells[r.unit]![c.base]!, aligns[i]!) : emptyCell(aligns[i]!)));
    return withAttrs(withCells(baseTrs[r.unit]!, cells), { 'data-merged-left': String(r.unit) });
  });
  const [header, ...body] = trs;
  const tbody = body.length > 0 ? `<tbody>\n${body.join('\n')}\n</tbody>\n` : '';
  return `${open}\n<thead>\n${header}\n</thead>\n${tbody}</table>\n`;
}
