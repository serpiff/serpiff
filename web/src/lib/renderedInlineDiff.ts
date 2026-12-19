// docs/design.md §19 "語単位の差分" (#88): which unit of a rendered row's base
// block is compared with which unit of its head block (the pure half — the
// text comes from the drawn DOM, `components/DiffView/renderedInlineDiffDom.ts`).

import type { DiffRow, RenderedBlock } from '../api/types';
import { inlineDiff, proseDiffFormatted, type InlineDiff } from './inlineDiff';
import { innermostUnitIndex } from './renderedComments';
import { linePairs, unitOfLine } from './renderedTableMerge';

/** A base unit and the head unit it is compared with. */
export interface UnitPair {
  base: number;
  head: number;
}

/** The units of `block` each with the lines it owns itself: its range minus
 * the ranges of the units nested in it (`innermostUnitIndex`). */
function ownLines(block: RenderedBlock): number[][] {
  const own = block.units.map((): number[] => []);
  for (let line = block.start_line; line <= block.end_line; line++) {
    const u = innermostUnitIndex(block.units, line);
    if (u !== -1) own[u]!.push(line);
  }
  return own;
}

/** The single value of `set`, `null` when it has none or several. */
function only(set: Set<number>): number | null {
  if (set.size !== 1) return null;
  return set.values().next().value as number;
}

/**
 * The 1:1 unit pairs of a row's two `html` blocks, through the raw line
 * pairs (`linePairs`: context, `modified` and `whitespace` rows): a base
 * unit and a head unit are a pair when the own lines of the base unit that
 * pair with a head line all land in that one head unit, and the own lines of
 * that head unit that pair with a base line all land in that one base unit
 * (each is the other's only counterpart). Lines with no counterpart
 * (added/removed rows) don't count against a pair; a line paired with a
 * line outside the other block's units does. Sorted by base unit.
 * Empty unless both are `html` blocks (code blocks are compared per line,
 * mermaid not at all).
 */
export function pairUnits(base: RenderedBlock | null, head: RenderedBlock | null, diffRows: readonly DiffRow[]): UnitPair[] {
  if (!base || !head || base.type !== 'html' || head.type !== 'html') return [];
  const { byBase, byHead } = linePairs(diffRows);
  const baseOwn = ownLines(base);
  const headOwn = ownLines(head);
  // A line paired with a line in no unit of the other block (a paragraph
  // split in two by a blank line) makes the unit not pair at all — only an
  // unpaired (added/removed) line is allowed.
  const headOfBase = baseOwn.map((lines) => {
    const heads = new Set<number>();
    for (const line of lines) {
      const p = byBase.get(line);
      if (!p) continue;
      const h = innermostUnitIndex(head.units, p.head);
      if (h === -1) return null;
      heads.add(h);
    }
    return only(heads);
  });
  const baseOfHead = headOwn.map((lines) => {
    const bases = new Set<number>();
    for (const line of lines) {
      const b = byHead.get(line);
      if (b === undefined) continue;
      const u = innermostUnitIndex(base.units, b);
      if (u === -1) return null;
      bases.add(u);
    }
    return only(bases);
  });
  const out: UnitPair[] = [];
  headOfBase.forEach((h, b) => {
    if (h !== null && baseOfHead[h] === b) out.push({ base: b, head: h });
  });
  return out;
}

/**
 * The 1:1 unit pairs of a row's two code blocks (#88 q2): a code unit is one
 * content line, and a base line pairs with a head line when the raw diff row
 * of it is `modified` (not context, `whitespace`, added or removed) and its
 * head line lies in a unit of the head block. Mermaid blocks (a diagram, one
 * unit over the whole block) are never compared. Sorted by base unit.
 */
export function pairCodeUnits(base: RenderedBlock | null, head: RenderedBlock | null, diffRows: readonly DiffRow[]): UnitPair[] {
  if (!base || !head || base.type !== 'code' || head.type !== 'code') return [];
  if (base.lang === 'mermaid' || head.lang === 'mermaid') return [];
  const { byBase } = linePairs(diffRows);
  const out: UnitPair[] = [];
  base.units.forEach((unit, b) => {
    if (unit.start_line !== unit.end_line) return;
    const p = byBase.get(unit.start_line);
    if (!p || !p.changed) return;
    const h = unitOfLine(head, p.head);
    if (h !== null) out.push({ base: b, head: h });
  });
  return out;
}

const MEMO_LIMIT = 500;
const memo = new Map<string, InlineDiff | null>();
const lineMemo = new Map<string, InlineDiff | null>();

/** {@link inlineDiff} (raw's line rule), memoized by the text pair. */
export function lineDiffCached(left: string, right: string): InlineDiff | null {
  const key = `${left.length}:${left}${right}`;
  if (lineMemo.has(key)) return lineMemo.get(key)!;
  const diff = inlineDiff(left, right);
  if (lineMemo.size >= MEMO_LIMIT) lineMemo.delete(lineMemo.keys().next().value as string);
  lineMemo.set(key, diff);
  return diff;
}

/** Runs of equal keys as `count*key` pieces, JSON-quoted so no key can
 * collide with the separators. */
function formatSignature(keys: readonly string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < keys.length; ) {
    let j = i + 1;
    while (j < keys.length && keys[j] === keys[i]) j++;
    parts.push(`${j - i}*${JSON.stringify(keys[i])}`);
    i = j;
  }
  return parts.join(',');
}

/** {@link proseDiffFormatted}, memoized by the text and format pairs (a row
 * is re-measured on every resize, search, and so on). */
export function proseDiffCached(
  left: string,
  right: string,
  leftFormat: readonly string[],
  rightFormat: readonly string[],
): InlineDiff | null {
  // A JSON array: every part is quoted, so none can run into another.
  const key = JSON.stringify([left, right, formatSignature(leftFormat), formatSignature(rightFormat)]);
  if (memo.has(key)) return memo.get(key)!;
  const diff = proseDiffFormatted(left, right, leftFormat, rightFormat);
  if (memo.size >= MEMO_LIMIT) memo.delete(memo.keys().next().value as string);
  memo.set(key, diff);
  return diff;
}
