// Issue #229 d5/d6 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに
// 合成する"): what a merged table (`renderedTableMerge.ts`) and a merged list
// (`renderedListMerge.ts`) share once they're drawn — which plan a row gets,
// its merged HTML, and finding a unit's element and its text in the merged
// DOM. Every merged unit element (`<tr>`, `<li>`) carries
// `data-merged-left="u"` (a base unit) and/or `data-merged-right="u"` (a head
// unit; both on one drawn once for both sides).

import type { DiffRow, DiffSide, RenderedBlock, RenderedRow } from '../api/types';
import { dropColorModeOnly } from './colorModeOnly';
import type { Theme } from './theme';
import { planListMerge, type ListMergePlan } from './renderedListMerge';
import { mergedTableHtml, planTableMerge, type TableMergePlan } from './renderedTableMerge';

/** How a two-block row is drawn as one table or one list. `baseTwin` maps a
 * base unit drawn as a head one to that head unit; `plainHead` are head
 * units drawn untinted though they're changed units (a list item whose
 * number alone changed; a table's header row that isn't the same row on both
 * sides, #252). */
export type MergePlan = TableMergePlan | ListMergePlan;

/** The unit element's tag of a plan's block kind. */
export function unitTagOf(plan: Pick<MergePlan, 'kind'>): 'tr' | 'li' {
  return plan.kind === 'table' ? 'tr' : 'li';
}

/** A table row's plan, else a list's (`null` for neither, or when it can't
 * merge — then the row is two blocks). */
export function planBlockMerge(row: Pick<RenderedRow, 'base' | 'head'>, diffRows: readonly DiffRow[]): MergePlan | null {
  return planTableMerge(row, diffRows) ?? planListMerge(row, diffRows);
}

const planCache = new WeakMap<RenderedRow, { diffRows: readonly DiffRow[]; plan: MergePlan | null }>();

/** {@link planBlockMerge}, memoized per row object (and the `diffRows` it
 * was planned against) — `lib/unified.ts` asks once per thread, `useSearch`
 * and `RenderedDiff.tsx` once per row. */
export function planBlockMergeCached(row: RenderedRow, diffRows: readonly DiffRow[]): MergePlan | null {
  const hit = planCache.get(row);
  if (hit && hit.diffRows === diffRows) return hit.plan;
  const plan = planBlockMerge(row, diffRows);
  planCache.set(row, { diffRows, plan });
  return plan;
}

/** The merged block's HTML from the server's own HTML (URLs still
 * unresolved — `markdownUrls.ts`'s `rewriteMergedHtml` resolves them per
 * unit afterwards). `null` if a side no longer splits. */
export function mergedBlockHtml(row: Pick<RenderedRow, 'base' | 'head'>, plan: MergePlan): string | null {
  if (plan.kind === 'list') return plan.html;
  const { base, head } = row;
  if (base?.type !== 'html' || head?.type !== 'html') return null;
  return mergedTableHtml(base.html, head.html, plan, base.units.length, head.units.length);
}

/** The selector of unit `unit` of side `side` in a merged block — the
 * element drawn for it, which for a base unit drawn once is the head one. */
export function mergedUnitSelector(side: DiffSide, unit: number): string {
  return `[data-merged-${side}="${unit}"]`;
}

/** The side and unit of the innermost merged unit element `el` is in — one
 * drawn once (tagged for both sides) is head's, the side its threads, "+"
 * and wash belong to. `null` outside every one. */
export function mergedUnitAt(el: Element): { side: DiffSide; unit: number } | null {
  const u = el.closest('[data-merged-left], [data-merged-right]');
  if (!u) return null;
  const right = u.getAttribute('data-merged-right');
  if (right !== null) return { side: 'right', unit: Number(right) };
  return { side: 'left', unit: Number(u.getAttribute('data-merged-left')) };
}

/** Elements whose direct text is only the whitespace between rows/items —
 * never part of any unit's text (a merged table/list has a different number
 * of them than either side). */
export const STRUCTURAL: ReadonlySet<string> = new Set(['UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR']);

const NOT_OWN_TEXT = '[data-merged-removed], [data-merged-empty]';

/** The unit element (`unitTag`) text node `node` is the OWN text of — its
 * innermost one, unless it's structural whitespace or a merged table's
 * removed-column heading / empty cell (#252). */
export function ownerUnit(node: Node, unitTag: 'tr' | 'li'): Element | null {
  const parent = node.parentElement;
  if (!parent || STRUCTURAL.has(parent.tagName)) return null;
  // #252: a merged table's removed column's header cell holds base's heading
  // and an empty cell stands in for a column the other side lacks — neither
  // is text of the row (head's `unitTextIndex` doesn't count them).
  if (parent.closest(NOT_OWN_TEXT)) return null;
  return parent.closest(unitTag);
}

/** `el`'s OWN text nodes, in order — not a nested unit's, not structural
 * whitespace. The same nodes, with the same text, in a side's block and in
 * the merged block, whatever else the merge put around or inside `el`. */
export function ownTextNodes(el: Element, unitTag: 'tr' | 'li'): Text[] {
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const out: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) if (ownerUnit(n, unitTag) === el) out.push(n as Text);
  return out;
}

/** One own text node of a unit, in a block's search text: `[start, end)`
 * there (`lib/search.ts`'s `defaultExtractHtmlText` offsets), and where it
 * starts in the unit's own text (`local`). */
export interface UnitTextSegment {
  unit: number;
  start: number;
  end: number;
  local: number;
}

const indexCache = new Map<Theme, WeakMap<RenderedBlock, UnitTextSegment[]>>();

/**
 * Every unit's own text within `block`'s search text — the same fragment
 * parse and text nodes `defaultExtractHtmlText` counts through, so a search
 * match's block offsets can be told apart by unit (drawn separately in a
 * merged block, maybe once for both sides). Units are the `unitTag`
 * elements in document order. Browser-only (a `<template>`), memoized per
 * block and theme: like `search.ts`'s `themedExtractHtmlText`, the html is
 * counted AFTER `dropColorModeOnly(html, theme)` (#188), the DOM that is
 * actually drawn.
 */
export function unitTextIndex(block: RenderedBlock, unitTag: 'tr' | 'li', theme: Theme): UnitTextSegment[] {
  let perTheme = indexCache.get(theme);
  if (!perTheme) {
    perTheme = new WeakMap();
    indexCache.set(theme, perTheme);
  }
  const hit = perTheme.get(block);
  if (hit) return hit;
  const template = document.createElement('template');
  template.innerHTML = block.type === 'html' ? dropColorModeOnly(block.html, theme) : '';
  const units: Element[] = Array.from(template.content.querySelectorAll(unitTag));
  const localLen = units.map(() => 0);
  const out: UnitTextSegment[] = [];
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  let offset = 0;
  let n: Node | null;
  while ((n = walker.nextNode())) {
    const len = (n as Text).data.length;
    const owner = ownerUnit(n, unitTag);
    const unit = owner ? units.indexOf(owner) : -1;
    if (unit !== -1 && len > 0) {
      out.push({ unit, start: offset, end: offset + len, local: localLen[unit]! });
      localLen[unit]! += len;
    }
    offset += len;
  }
  perTheme.set(block, out);
  return out;
}

/** A search match `[start, end)` over a block's text, cut into its units'
 * own text — `unit` plus offsets local to that unit's own text (text
 * between units is dropped: nothing's drawn there to highlight). */
export function splitMatchByUnit(index: readonly UnitTextSegment[], start: number, end: number): { unit: number; start: number; end: number }[] {
  const byUnit = new Map<number, { unit: number; start: number; end: number }>();
  for (const seg of index) {
    const s = Math.max(start, seg.start);
    const e = Math.min(end, seg.end);
    if (s >= e) continue;
    const ls = seg.local + (s - seg.start);
    const le = seg.local + (e - seg.start);
    const prev = byUnit.get(seg.unit);
    byUnit.set(seg.unit, prev ? { unit: seg.unit, start: Math.min(prev.start, ls), end: Math.max(prev.end, le) } : { unit: seg.unit, start: ls, end: le });
  }
  return [...byUnit.values()];
}

/** The unit whose own text holds offset `offset`, and the offset within
 * that own text — where a search landing on `offset` puts its caret. `null`
 * between units. */
export function unitOfOffset(index: readonly UnitTextSegment[], offset: number): { unit: number; offset: number } | null {
  const seg = index.find((s) => offset >= s.start && offset < s.end);
  return seg ? { unit: seg.unit, offset: seg.local + (offset - seg.start) } : null;
}

/** Where a search landing on `start` (offsets into `block`'s search text,
 * `block` being side `side`'s) goes in a merged block under `root`: a caret
 * in that unit's own text (a base unit drawn once lands on its head twin),
 * or the unit element itself when the caret can't be placed. `null`
 * between units or when the unit isn't there. */
export function mergedLandingTarget(root: ParentNode, block: RenderedBlock, side: DiffSide, start: number, unitTag: 'tr' | 'li', theme: Theme): Range | HTMLElement | null {
  const pos = unitOfOffset(unitTextIndex(block, unitTag, theme), start);
  const unitEl = pos ? root.querySelector<HTMLElement>(mergedUnitSelector(side, pos.unit)) : null;
  if (!pos || !unitEl) return null;
  let offset = pos.offset;
  for (const n of ownTextNodes(unitEl, unitTag)) {
    if (offset < n.data.length) {
      const range = document.createRange();
      range.setStart(n, offset);
      range.setEnd(n, offset);
      return range;
    }
    offset -= n.data.length;
  }
  return unitEl;
}
