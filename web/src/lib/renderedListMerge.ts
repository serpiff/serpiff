// Issue #229 d6 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに合成する"
// "リスト"): in the Unified layout, a two-block rendered row whose blocks are
// both lists is drawn as ONE list — its items (units) paired through the raw
// line diff, nested lists merged the same way, laid out the way raw's
// Unified layout lays out lines. Unlike a table (`renderedTableMerge.ts`,
// flat rows split as strings), a list nests, so this works on a parsed
// (inert `<template>`) copy of each side's server HTML and builds the
// merged list as a DOM tree, serialized once — browser-only; `null` without
// a `document`. Every merged `<li>` is tagged like a merged `<tr>`
// (`renderedMerge.ts`).

import type { DiffRow, RenderedBlock, RenderedRow } from '../api/types';
import { changedUnits, innermostUnitIndex } from './renderedComments';
import { linePairs } from './renderedTableMerge';

/** How a two-block list row is drawn as one list — see `renderedMerge.ts`'s
 * `MergePlan`. `html` is the merged list (the server's HTML, URLs not yet
 * resolved), every `<li>` tagged with its unit(s), an ordered list's items
 * each carrying their own side's number as `value`. */
export interface ListMergePlan {
  kind: 'list';
  html: string;
  baseTwin: Map<number, number>;
  plainHead: Set<number>;
}

class NoMerge extends Error {}
function fail(): never {
  throw new NoMerge();
}

interface Side {
  block: RenderedBlock;
  root: Element;
  lis: Element[];
  unitOf: Map<Element, number>;
  /** Each unit's own lines — its range without its nested items' ranges. */
  own: number[][];
}

function parseSide(block: RenderedBlock): Side | null {
  if (block.type !== 'html' || !/^\s*<[uo]l\b/.test(block.html)) return null;
  const template = document.createElement('template');
  template.innerHTML = block.html;
  const roots = Array.from(template.content.children);
  const root = roots[0];
  if (roots.length !== 1 || !root || (root.tagName !== 'UL' && root.tagName !== 'OL')) return null;
  const lis = Array.from(root.querySelectorAll('li'));
  if (lis.length === 0 || lis.length !== block.units.length) return null;
  const unitOf = new Map(lis.map((li, i) => [li, i] as const));
  const own = lis.map((li, i) => {
    const u = block.units[i]!;
    const nested = Array.from(li.querySelectorAll('li')).map((d) => block.units[unitOf.get(d)!]!);
    const lines: number[] = [];
    for (let line = u.start_line; line <= u.end_line; line++) {
      if (!nested.some((n) => line >= n.start_line && line <= n.end_line)) lines.push(line);
    }
    return lines;
  });
  return { block, root, lis, unitOf, own };
}

const items = (list: Element | null): Element[] => (list ? Array.from(list.children).filter((c) => c.tagName === 'LI') : []);
const childLists = (li: Element): Element[] => Array.from(li.children).filter((c) => c.tagName === 'UL' || c.tagName === 'OL');
/** A loose list wraps its items' text in `<p>`; a tight one doesn't. */
const isLoose = (list: Element): boolean => items(list).some((li) => li.firstElementChild?.tagName === 'P');
/** An ordered list's first number — 1 without a `start`, else `start` as
 * is (`0` and negative numbers included). */
const startOf = (list: Element | null): number => {
  const start = list?.getAttribute('start');
  if (start === null || start === undefined) return 1;
  const n = Number(start);
  return Number.isFinite(n) ? n : 1;
};
/** An item's content, number aside (an ordered item's number isn't in its
 * HTML — only its position is), and line positions aside. */
const contentKey = (li: Element): string => li.innerHTML.replace(/\sdata-sourcepos="[^"]*"/g, '');

/**
 * Whether `row` (drawn as two blocks in Unified) merges into one list, and
 * how — `null` when it doesn't (then it stays two blocks). Items pair
 * through the raw line diff (an item's OWN lines — its range without its
 * nested items' — to the innermost item holding the paired line), one to
 * one, in order, and only within the same list level. Then, per list level:
 *
 * - a pair whose own lines are all context (or whitespace-only) is drawn
 *   once, from head, and its nested lists are merged the same way;
 * - a run of changed pairs and one-sided items draws base's items (with
 *   their nested lists, whole) first, then head's — except, in an ordered
 *   list, items whose content is the same on both sides (only their number
 *   moved, an item inserted or removed above them): drawn once, head's
 *   number, untinted (`plainHead`), matched in order within the run;
 * - each ordered item says its own side's number (`value`).
 *
 * Not merged (two blocks): a list type (`ul`/`ol`), `start` or loose/tight
 * that differs at any level; an item paired with an item of another level,
 * or with a line outside the other list; crossing pairs; a one-sided item
 * that isn't a changed unit of its side (d5's guards).
 */
export function planListMerge(row: Pick<RenderedRow, 'base' | 'head'>, diffRows: readonly DiffRow[]): ListMergePlan | null {
  if (typeof document === 'undefined' || !row.base || !row.head) return null;
  const base = parseSide(row.base);
  const head = parseSide(row.head);
  if (!base || !head) return null;
  try {
    return merge(base, head, diffRows);
  } catch (e) {
    if (e instanceof NoMerge) return null;
    throw e;
  }
}

function merge(base: Side, head: Side, diffRows: readonly DiffRow[]): ListMergePlan {
  const { byBase, byHead } = linePairs(diffRows);
  const headOfBase = new Map<number, number>();
  const baseOfHead = new Map<number, number>();
  const unchangedLines = new Map<string, number>();
  base.own.forEach((lines, b) => {
    for (const line of lines) {
      const p = byBase.get(line);
      if (!p) continue;
      const h = innermostUnitIndex(head.block.units, p.head);
      if (h === -1) fail(); // Paired with a line outside the head list.
      if ((headOfBase.get(b) ?? h) !== h || (baseOfHead.get(h) ?? b) !== b) fail(); // Not one to one.
      headOfBase.set(b, h);
      baseOfHead.set(h, b);
      if (!p.changed) unchangedLines.set(`${b}:${h}`, (unchangedLines.get(`${b}:${h}`) ?? 0) + 1);
    }
  });
  head.own.forEach((lines) => {
    for (const line of lines) {
      const b = byHead.get(line);
      if (b !== undefined && innermostUnitIndex(base.block.units, b) === -1) fail(); // Outside the base list.
    }
  });
  const same = (b: number, h: number) => {
    const n = unchangedLines.get(`${b}:${h}`) ?? 0;
    return n === base.own[b]!.length && n === head.own[h]!.length;
  };
  const baseChanged = changedUnits(base.block, 'left', diffRows);
  const headChanged = changedUnits(head.block, 'right', diffRows);
  const baseTwin = new Map<number, number>();
  const plainHead = new Set<number>();

  const tag = (el: Element, side: 'left' | 'right', unit: number) => el.setAttribute(`data-merged-${side}`, String(unit));

  /** `li` whole (nested lists and all) as one side's. */
  const whole = (li: Element, s: Side, side: 'left' | 'right', value: number | null): Element => {
    // d6 review a2: drawn tinted as (part of) a change, so it must be one —
    // an item on one side only must be a changed unit of that side; an item
    // of a pair that isn't the same needs a change on EITHER side (a
    // continuation line added to a head item leaves every own line of its
    // base twin a context line).
    const unit = s.unitOf.get(li)!;
    const other = side === 'left' ? headOfBase.get(unit) : baseOfHead.get(unit);
    const changed =
      other === undefined
        ? (side === 'left' ? baseChanged : headChanged).has(unit)
        : side === 'left'
          ? baseChanged.has(unit) || headChanged.has(other)
          : headChanged.has(unit) || baseChanged.has(other);
    if (!changed) fail();
    const clone = li.cloneNode(true) as Element;
    const originals = [li, ...li.querySelectorAll('li')];
    const clones = [clone, ...clone.querySelectorAll('li')];
    originals.forEach((o, i) => tag(clones[i]!, side, s.unitOf.get(o)!));
    // #301: a pair is drawn base then head, each with its own nested lists,
    // so leaving the nested items untinted would show the same unchanged
    // children twice. Marked so the "nested items are not tinted" rules
    // (`RenderedDiff.module.css`, `unitLineSegmentsInPane`) stand down.
    clone.setAttribute('data-merged-whole', '');
    if (value !== null) clone.setAttribute('value', String(value));
    return clone;
  };

  /** A number-only pair: head's `h` whole, standing for `b` too, untinted. */
  const numberOnly = (b: Element, h: Element, value: number | null): Element => {
    const clone = h.cloneNode(true) as Element;
    const bs = [b, ...b.querySelectorAll('li')];
    const hs = [h, ...h.querySelectorAll('li')];
    const clones = [clone, ...clone.querySelectorAll('li')];
    if (bs.length !== hs.length) fail();
    hs.forEach((o, i) => {
      const hu = head.unitOf.get(o)!;
      const bu = base.unitOf.get(bs[i]!)!;
      tag(clones[i]!, 'right', hu);
      tag(clones[i]!, 'left', bu);
      baseTwin.set(bu, hu);
      plainHead.add(hu);
    });
    if (value !== null) clone.setAttribute('value', String(value));
    return clone;
  };

  /** An unchanged pair: head's `h` once, its nested lists merged. */
  const once = (b: Element, h: Element, value: number | null): Element => {
    const bu = base.unitOf.get(b)!;
    const hu = head.unitOf.get(h)!;
    const clone = h.cloneNode(false) as Element;
    tag(clone, 'right', hu);
    tag(clone, 'left', bu);
    baseTwin.set(bu, hu);
    if (value !== null) clone.setAttribute('value', String(value));
    const bLists = childLists(b);
    const hLists = childLists(h);
    if (bLists.length !== hLists.length && bLists.length !== 0) fail();
    let k = 0;
    for (const child of Array.from(h.childNodes)) {
      if (child instanceof Element && (child.tagName === 'UL' || child.tagName === 'OL')) {
        clone.append(mergeList(bLists[k] ?? null, child));
        k++;
      } else {
        clone.append(child.cloneNode(true));
      }
    }
    return clone;
  };

  function mergeList(bList: Element | null, hList: Element): Element {
    if (bList && (bList.tagName !== hList.tagName || startOf(bList) !== startOf(hList) || isLoose(bList) !== isLoose(hList))) fail();
    const ordered = hList.tagName === 'OL';
    const bItems = items(bList);
    const hItems = items(hList);
    const bNo = (li: Element) => (ordered ? startOf(bList) + bItems.indexOf(li) : null);
    const hNo = (li: Element) => (ordered ? startOf(hList) + hItems.indexOf(li) : null);
    const out = hList.cloneNode(false) as Element;
    let runBase: Element[] = [];
    let runHead: Element[] = [];
    const flush = () => {
      // Ordered: items the same on both sides (their number alone moved)
      // are matched in order and drawn once; everything else base, then head.
      const matches = ordered ? lcs(runBase.map(contentKey), runHead.map(contentKey)) : [];
      let bi = 0;
      let hj = 0;
      for (const [mi, mj] of [...matches, [runBase.length, runHead.length] as const]) {
        for (; bi < mi; bi++) out.append(whole(runBase[bi]!, base, 'left', bNo(runBase[bi]!)));
        for (; hj < mj; hj++) out.append(whole(runHead[hj]!, head, 'right', hNo(runHead[hj]!)));
        if (mi < runBase.length && mj < runHead.length) {
          out.append(numberOnly(runBase[mi]!, runHead[mj]!, hNo(runHead[mj]!)));
          bi = mi + 1;
          hj = mj + 1;
        }
      }
      runBase = [];
      runHead = [];
    };
    const inItems = (list: Element[], lis: Element[], unit: number | undefined): Element | undefined => {
      if (unit === undefined) return undefined;
      const li = lis[unit]!;
      if (!list.includes(li)) fail(); // Paired with an item of another level.
      return li;
    };
    let i = 0;
    let j = 0;
    while (i < bItems.length || j < hItems.length) {
      const b = bItems[i];
      const h = hItems[j];
      const hb = b ? inItems(hItems, head.lis, headOfBase.get(base.unitOf.get(b)!)) : undefined;
      const bh = h ? inItems(bItems, base.lis, baseOfHead.get(head.unitOf.get(h)!)) : undefined;
      if (b && !hb) {
        runBase.push(b);
        i++;
      } else if (h && !bh) {
        runHead.push(h);
        j++;
      } else if (b && h && hb === h && bh === b) {
        if (same(base.unitOf.get(b)!, head.unitOf.get(h)!)) {
          flush();
          out.append(once(b, h, hNo(h)));
        } else {
          runBase.push(b);
          runHead.push(h);
        }
        i++;
        j++;
      } else {
        fail(); // Pairs cross — not in order.
      }
    }
    flush();
    return out;
  }

  const merged = mergeList(base.root, head.root);
  return { kind: 'list', html: `${merged.outerHTML}\n`, baseTwin, plainHead };
}

/** The index pairs of a longest common subsequence of `a` and `b`, in order. */
function lcs(a: readonly string[], b: readonly string[]): (readonly [number, number])[] {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: (readonly [number, number])[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}
