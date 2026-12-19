// @vitest-environment happy-dom
//
// Issue #229 d5: `tableUnitTextRanges` — the DOM half of telling a table
// block's search matches apart by table row (`renderedTableMerge.ts`).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { blobUrl } from '../api/client';
import type { DiffRow, RenderedBlock, RenderedRow } from '../api/types';
import { pairedInlineRanges } from '../components/DiffView/renderedInlineDiffDom';
import { renderedUnitMark } from './diffSigns';
import { rewriteMergedHtml, type MarkdownBlockUrlContext } from './markdownUrls';
import columnsRaw from './fixtures/unifiedTableColumns.json?raw';
import fixtureRaw from './fixtures/unifiedTables.json?raw';
import { defaultExtractHtmlText } from './search';
import { mergedLandingTarget, mergedUnitAt, ownTextNodes, splitMatchByUnit, unitOfOffset, unitTextIndex } from './renderedMerge';
import { mergedTableHtml, planTableMerge } from './renderedTableMerge';
import { renderedBaseHidden } from './useSearch';

const { renderedRows } = JSON.parse(fixtureRaw) as { renderedRows: RenderedRow[] };

describe('unitTextIndex on a table', () => {
  it('gives each table row its own text within the search text', () => {
    const block = renderedRows[3]!.base!; // Plan/Price/Seats, Team at 1000.
    const text = defaultExtractHtmlText(block.type === 'html' ? block.html : '');
    const index = unitTextIndex(block, 'tr', 'light');
    const own = [0, 1, 2, 3].map((u) =>
      index
        .filter((s) => s.unit === u)
        .map((s) => text.slice(s.start, s.end))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    );
    expect(own).toEqual(['Plan Price Seats', 'Free 0 1', 'Team 1000 10', 'Business 5000 50']);
  });

  it('cuts a match into row-local pieces, and finds the row of an offset', () => {
    const block = renderedRows[3]!.base!;
    const text = defaultExtractHtmlText(block.type === 'html' ? block.html : '');
    const index = unitTextIndex(block, 'tr', 'light');
    const at = text.indexOf('1000');
    const [piece] = splitMatchByUnit(index, at, at + 4);
    expect(piece!.unit).toBe(2);
    expect(piece!.end - piece!.start).toBe(4);
    expect(unitOfOffset(index, at)).toEqual({ unit: 2, offset: piece!.start });
    // A match spanning two rows is cut in two.
    const from = text.indexOf('10\n');
    const to = text.indexOf('Business') + 3;
    expect(splitMatchByUnit(index, from, to).map((p) => p.unit)).toEqual([2, 3]);
  });
});

describe('merged table in the DOM (d5 review)', () => {
  const ctxFor = (side: 'base' | 'head'): MarkdownBlockUrlContext => ({
    sessionId: 4,
    side,
    v: 'v1',
    isPullRequest: false,
    repo: null,
    sha: side === 'base' ? 'b0' : 'h0',
    brokenClassNames: { broken: 'broken', label: 'brokenLabel' },
    origin: 'https://serpiff.local',
  });
  const img = (name: string) => `<img src="https://repo.serpiff.invalid/${name}.png" alt="${name}">`;
  const table = (cells: string[]): RenderedBlock => ({
    type: 'html',
    html: `<table>\n<thead>\n<tr>\n<th>a</th>\n</tr>\n</thead>\n<tbody>\n${cells.map((c) => `<tr>\n<td>${c}</td>\n</tr>`).join('\n')}\n</tbody>\n</table>\n`,
    start_line: 1,
    end_line: cells.length + 2,
    units: [1, ...cells.map((_, i) => i + 3)].map((l) => ({ start_line: l, end_line: l })),
  });
  const ctx = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: '' }, right: { number: n, text: '' } });
  const mod = (n: number): DiffRow => ({ kind: 'modified', left: { number: n, text: '' }, right: { number: n, text: '' } });
  // Row 1 unchanged (drawn once), row 2 changed (base then head).
  const base = table([`one ${img('same')}`, `two ${img('old')}`]);
  const head = table([`one ${img('same')}`, `TWO ${img('new')}`]);
  const plan = planTableMerge({ base, head }, [ctx(1), ctx(2), ctx(3), mod(4)])!;
  const htmlOf = (b: RenderedBlock) => (b.type === 'html' ? b.html : '');

  it('splits the server HTML first, then resolves each row\'s URLs for its own side', () => {
    expect(plan).not.toBeNull();
    const merged = mergedTableHtml(htmlOf(base), htmlOf(head), plan, 3, 3)!;
    // The split ran on the server's sentinel URLs…
    expect(merged).toContain('https://repo.serpiff.invalid/old.png');
    const html = rewriteMergedHtml(merged, ctxFor('base'), ctxFor('head'));
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const srcOf = (sel: string) => doc.querySelector(`${sel} img`)?.getAttribute('src');
    // …and each row resolved on its own side: the base row at base, the
    // head row and the row drawn once at head.
    expect(srcOf('tr[data-merged-left="2"]:not([data-merged-right])')).toBe(blobUrl(4, 'base', 'old.png', 'v1'));
    expect(srcOf('tr[data-merged-right="2"]')).toBe(blobUrl(4, 'head', 'new.png', 'v1'));
    expect(srcOf('tr[data-merged-right="1"]')).toBe(blobUrl(4, 'head', 'same.png', 'v1'));
  });

  function mount(): HTMLElement {
    const root = document.createElement('div');
    root.innerHTML = mergedTableHtml(htmlOf(base), htmlOf(head), plan, 3, 3)!;
    document.body.append(root);
    return root;
  }

  it('tells the hovered row\'s side and unit (a row drawn once is head\'s)', () => {
    const root = mount();
    const cell = (sel: string) => root.querySelector(`${sel} td`)!;
    expect(mergedUnitAt(cell('tr[data-merged-left="2"]:not([data-merged-right])'))).toEqual({ side: 'left', unit: 2 });
    expect(mergedUnitAt(cell('tr[data-merged-right="2"]'))).toEqual({ side: 'right', unit: 2 });
    expect(mergedUnitAt(cell('tr[data-merged-right="1"]'))).toEqual({ side: 'right', unit: 1 });
    expect(mergedUnitAt(root)).toBeNull();
  });

  it('lands a search match in its own side\'s row', () => {
    const root = mount();
    const at = (block: RenderedBlock, side: 'left' | 'right', needle: string) => {
      const text = defaultExtractHtmlText(htmlOf(block));
      const target = mergedLandingTarget(root, block, side, text.indexOf(needle), 'tr', 'light');
      const node = target instanceof Range ? target.startContainer : target;
      return (node instanceof Element ? node : node?.parentElement)?.closest('tr');
    };
    expect(at(base, 'left', 'two')?.getAttribute('data-merged-right')).toBeNull();
    expect(at(base, 'left', 'two')?.getAttribute('data-merged-left')).toBe('2');
    expect(at(head, 'right', 'TWO')?.getAttribute('data-merged-right')).toBe('2');
    // A base match in a row drawn once lands on that (head) row.
    expect(at(base, 'left', 'one')?.getAttribute('data-merged-right')).toBe('1');
  });
});

describe('a merged table whose columns change (#252, unified-table-columns/tables.md)', () => {
  const { diffRows, renderedRows: colRows } = JSON.parse(columnsRaw) as { diffRows: DiffRow[]; renderedRows: RenderedRow[] };
  const htmlOf = (b: RenderedBlock | null) => (b?.type === 'html' ? b.html : '');
  function mountRow(i: number) {
    const row = colRows[i]!;
    const plan = planTableMerge(row, diffRows)!;
    const root = document.createElement('div');
    root.innerHTML = mergedTableHtml(htmlOf(row.base), htmlOf(row.head), plan, row.base!.units.length, row.head!.units.length)!;
    document.body.append(root);
    return { row, plan, root };
  }
  const landing = (root: HTMLElement, block: RenderedBlock, side: 'left' | 'right', needle: string) => {
    const text = defaultExtractHtmlText(htmlOf(block));
    const target = mergedLandingTarget(root, block, side, text.indexOf(needle), 'tr', 'light');
    return target instanceof Range ? target.startContainer.parentElement : target;
  };
  const rowEl = (root: HTMLElement, side: 'left' | 'right', unit: number) => root.querySelector<HTMLElement>(`[data-merged-${side}="${unit}"]`)!;

  it('lands a search match on an added column\'s value in the right cell (c11)', () => {
    const { row, root } = mountRow(22);
    const el = landing(root, row.head!, 'right', 'quokka-grpc')!;
    expect(el.tagName).toBe('TD');
    expect(el.textContent).toBe('quokka-grpc');
    expect(el.closest('tr')?.getAttribute('data-merged-right')).toBe('2');
  });

  it('keeps each side\'s cell order in a reordered table (c4)', () => {
    const { row, root } = mountRow(8);
    // Head: Name Team Role — the merged header has base's Role between them.
    const headerCells = [...rowEl(root, 'right', 0).children].map((c) => `${c.textContent}${c.hasAttribute('data-merged-removed') ? '-' : c.hasAttribute('data-merged-added') ? '+' : ''}`);
    expect(headerCells).toEqual(['Name', 'Role-', 'Team', 'Role+']);
    expect(landing(root, row.head!, 'right', 'Admin')?.textContent).toBe('Admin');
    const added = landing(root, row.head!, 'right', 'Role');
    expect(added?.hasAttribute('data-merged-added')).toBe(true);
    // Base's rows: Name Role Team, with an empty cell where head's Role goes.
    expect(landing(root, row.base!, 'left', 'Viewer')?.textContent).toBe('Viewer');
    expect(landing(root, row.base!, 'left', 'Web')?.textContent).toBe('Web');
  });

  it('leaves the removed column\'s heading and empty cells out of a row\'s own text', () => {
    const { root } = mountRow(8);
    const header = rowEl(root, 'right', 0);
    expect(header.textContent).toContain('Role');
    expect(ownTextNodes(header, 'tr').map((n) => n.data)).toEqual(['Name', 'Team', 'Role']);
    const baseRow = root.querySelector('[data-merged-left="1"]:not([data-merged-right])')!;
    expect(baseRow.querySelector('td[data-merged-empty]')).not.toBeNull();
    expect(ownTextNodes(baseRow, 'tr').map((n) => n.data)).toEqual(['Grace', 'Admin', 'Core']);
  });

  it('word-compares a row with an added column: only the added value is a changed range (c11)', () => {
    const { root } = mountRow(22);
    const baseEl = root.querySelector<HTMLElement>('[data-merged-left="1"]:not([data-merged-right])')!;
    const headEl = rowEl(root, 'right', 1);
    const ranges = pairedInlineRanges(baseEl, headEl)!;
    expect(ranges.removed).toEqual([]);
    expect(ranges.added.map((r) => r.toString())).toEqual(['quokka-http']);
  });

  it('draws the header row untinted when it isn\'t the same row on both sides, and a body row tinted', () => {
    for (const i of [2, 8, 20, 24]) expect([...planTableMerge(colRows[i]!, diffRows)!.plainHead]).toEqual([0]);
    const { plan } = mountRow(22);
    const mark = (unit: number) => renderedUnitMark('right', { changed: true, paired: false, plainHead: plan.plainHead.has(unit) });
    expect(mark(0)).toMatchObject({ tint: false, sign: '' });
    expect(mark(1).tint).toBe(true);
    // A header that did not change keeps the old behaviour (no `plainHead`).
    expect(planTableMerge(renderedRows[3]!, JSON.parse(fixtureRaw).diffRows)!.plainHead.size).toBe(0);
  });

  const cssRaw = readFileSync(join(import.meta.dirname, '../components/DiffView/RenderedDiff.module.css'), 'utf8');

  it('has styles for the removed, added and empty cells of a merged pane', () => {
    expect(cssRaw).toMatch(/\[data-pane-side='merged'\] table th\[data-merged-removed\]\s*\{\s*background: var\(--diff-removed-bg\)/);
    expect(cssRaw).toMatch(/\[data-pane-side='merged'\] table th\[data-merged-added\]\s*\{\s*background: var\(--diff-added-bg\)/);
    expect(cssRaw).toMatch(/td\[data-merged-empty\]\s*\{\s*background: repeating-linear-gradient/);
  });

  it('keeps text typed into an empty cell out of the row\'s own text', () => {
    const { root } = mountRow(8);
    const baseRow = root.querySelector('[data-merged-left="1"]:not([data-merged-right])')!;
    baseRow.querySelector('td[data-merged-empty]')!.textContent = 'stray';
    expect(ownTextNodes(baseRow, 'tr').map((n) => n.data)).toEqual(['Grace', 'Admin', 'Core']);
  });

  it('counts a removed column\'s heading in base\'s unit 0 but draws it as head\'s header (c3)', () => {
    const row = colRows[6]!;
    const plan = planTableMerge(row, diffRows)!;
    const text = defaultExtractHtmlText(htmlOf(row.base));
    const at = text.indexOf('Role');
    expect(unitOfOffset(unitTextIndex(row.base!, 'tr', 'light'), at)?.unit).toBe(0);
    expect(plan.baseTwin.has(0)).toBe(true);
    const hidden = renderedBaseHidden(colRows, diffRows, (b, t) => unitTextIndex(b, t, 'light'));
    expect(hidden.get(6)!.units.has(0)).toBe(true);
  });

  it('resolves a removed column\'s heading image at base, in head\'s header row', () => {
    const img = (name: string) => `<img src="https://repo.serpiff.invalid/${name}.png" alt="${name}">`;
    const merged = '<table>\n<thead>\n<tr data-merged-right="0" data-merged-left="0">\n<th>a</th>\n<th data-merged-removed="">' + img('old') + '</th>\n<th data-merged-added="">' + img('new') + '</th>\n</tr>\n</thead>\n</table>\n';
    const ctx = (side: 'base' | 'head'): MarkdownBlockUrlContext => ({
      sessionId: 4, side, v: 'v1', isPullRequest: false, repo: null, sha: side === 'base' ? 'b0' : 'h0', brokenClassNames: { broken: 'broken', label: 'brokenLabel' }, origin: 'https://serpiff.local',
    });
    const doc = new DOMParser().parseFromString(rewriteMergedHtml(merged, ctx('base'), ctx('head')), 'text/html');
    expect(doc.querySelector('th[data-merged-removed] img')?.getAttribute('src')).toBe(blobUrl(4, 'base', 'old.png', 'v1'));
    expect(doc.querySelector('th[data-merged-added] img')?.getAttribute('src')).toBe(blobUrl(4, 'head', 'new.png', 'v1'));
  });
});
