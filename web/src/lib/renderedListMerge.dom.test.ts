// @vitest-environment happy-dom
//
// Issue #229 d6 (docs/design.md §2 "Unified 表示" "表とリストは 1 つに合成する"
// "リスト"): which two-block list rows merge into one list in the Unified
// layout, and how. Fixtures are the server's own output: `unified/lists.md`
// of noi/serpiff-examples PR #27 (`/diffs` rows with text dropped, and
// `/rendered` rows), and `crates/core`'s `diff_text` + `render_blocks` +
// `pair_blocks` on the small base/head pairs of `unifiedListCases.json`.

import { describe, expect, it } from 'vitest';

import { blobUrl } from '../api/client';
import type { DiffRow, RenderedBlock, RenderedRow, LineThread } from '../api/types';
import casesRaw from './fixtures/unifiedListCases.json?raw';
import listsRaw from './fixtures/unifiedLists.json?raw';
import { rewriteMergedHtml, type MarkdownBlockUrlContext } from './markdownUrls';
import { planListMerge, type ListMergePlan } from './renderedListMerge';
import { mergedLandingTarget, mergedUnitAt, splitMatchByUnit, unitTextIndex } from './renderedMerge';
import { defaultExtractHtmlText } from './search';
import { unifiedRenderedUnitRef } from './unified';
import { isHiddenBaseOffset, renderedBaseHidden, renderedByUnitForLayout, renderedThreadUnitKeys } from './useSearch';

const lists = JSON.parse(listsRaw) as { diffRows: DiffRow[]; renderedRows: RenderedRow[] };
const cases = JSON.parse(casesRaw) as Record<string, { base: string; head: string; diffRows: DiffRow[]; renderedRows: RenderedRow[] }>;

/** The merged list as short strings, one per `<li>` in order — `b2` a base
 * item, `h2` a head item, `h3=b2` one drawn once for both; `·` marks an
 * untinted number-only item, `#n` its `value`, and a nested list follows its
 * item in brackets. */
function layout(plan: ListMergePlan | null): string | null {
  if (!plan) return null;
  const template = document.createElement('template');
  template.innerHTML = plan.html;
  const walk = (list: Element): string =>
    Array.from(list.children)
      .filter((c) => c.tagName === 'LI')
      .map((li) => {
        const l = li.getAttribute('data-merged-left');
        const r = li.getAttribute('data-merged-right');
        let s = r !== null ? (l !== null ? `h${r}=b${l}` : `h${r}`) : `b${l}`;
        if (r !== null && plan.plainHead.has(Number(r))) s += '·';
        const v = li.getAttribute('value');
        if (v !== null) s += `#${v}`;
        const nested = Array.from(li.children).filter((c) => c.tagName === 'UL' || c.tagName === 'OL');
        for (const n of nested) s += `[${walk(n)}]`;
        return s;
      })
      .join(' ');
  return walk(template.content.firstElementChild!);
}

const planOfList = (i: number) => planListMerge(lists.renderedRows[i]!, lists.diffRows);
const planOfCase = (name: string) => {
  const c = cases[name]!;
  expect(c.renderedRows).toHaveLength(1);
  return planListMerge(c.renderedRows[0]!, c.diffRows);
};

describe('planListMerge on unified/lists.md', () => {
  it('merges a changed item as base then head, the rest once', () => {
    // #3 "Item change".
    expect(layout(planOfList(3))).toBe('h0=b0 b1 h1 h2=b2');
  });

  it('merges added and removed items in place', () => {
    // #5 "Item added", #7 "Item removed".
    expect(layout(planOfList(5))).toBe('h0=b0 h1=b1 h2');
    expect(layout(planOfList(7))).toBe('h0=b0 b1 h1=b2');
  });

  it('draws an unchanged parent once and merges its nested list', () => {
    // #9 "Nested child changed": South dock changed under Warehouse.
    expect(layout(planOfList(9))).toBe('h0=b0[h1=b1 b2 h2] h3=b3');
  });

  it('keeps a list whose nesting changed as two blocks', () => {
    // #11 "Nested one level deeper": Apples/Pears moved under Fruit.
    expect(planOfList(11)).toBeNull();
  });

  it('numbers an ordered list per side, and draws items only renumbered once, untinted', () => {
    // #13 "Numbered insert": "3. Apply a coupon" inserted; Pay and Wait
    // move to 4. and 5. — the line diff pairs them with other items, but
    // their content is the same, so each is drawn once with head's number.
    expect(layout(planOfList(13))).toBe('h0=b0#1 h1=b1#2 h2#3 h3=b2·#4 h4=b3·#5');
  });

  it('draws a task whose check changed as a changed pair', () => {
    // #15 "Task check".
    expect(layout(planOfList(15))).toBe('h0=b0 b1 h1 h2=b2');
  });

  it('merges loose items with paragraphs and code item by item, and a long list', () => {
    // #19: the second item's paragraph and code changed.
    expect(layout(planOfList(19))).toBe('h0=b0 b1 h1 h2=b2');
    // #21: Step 11 changed.
    const long = layout(planOfList(21))!.split(' ');
    expect(long).toHaveLength(21);
    expect(long.slice(9, 12)).toEqual(['h9=b9', 'b10', 'h10']);
  });

  it('never merges non-list rows', () => {
    expect(planOfList(0)).toBeNull();
    expect(planOfList(2)).toBeNull();
  });
});

describe('planListMerge on more real server rows', () => {
  it('shows an insertion in an ordered list as one new item, the shifted ones once', () => {
    expect(layout(planOfCase('renumber'))).toBe('h0=b0#1 h1#2 h2=b1·#3 h3=b2·#4');
    expect(layout(planOfCase('remove_ol'))).toBe('h0=b0#1 b1#2 h1=b2·#2');
  });

  it('keeps lists whose start, kind or looseness changed as two blocks', () => {
    expect(planOfCase('start')).toBeNull();
    expect(planOfCase('kind')).toBeNull();
    expect(planOfCase('loose')).toBeNull();
  });

  it('merges a nested list added under an unchanged item as head-only items', () => {
    expect(layout(planOfCase('child_added'))).toBe('h0=b0[h1] h2=b1');
  });

  it('draws a changed parent as base then head, each with its own nested list', () => {
    expect(layout(planOfCase('parent_changed'))).toBe('b0[b1] h0[h1] h2=b2');
  });

  it('marks a changed pair drawn whole with its nested lists (#301)', () => {
    const template = document.createElement('template');
    template.innerHTML = planOfCase('parent_changed')!.html;
    const marked = Array.from(template.content.querySelectorAll('li[data-merged-whole]'));
    // Both the base and the head copy of the parent, not the nested items'
    // own `li` (they sit inside the mark) nor the item drawn once.
    expect(marked.map((li) => li.getAttribute('data-merged-left') ?? li.getAttribute('data-merged-right'))).toEqual(['0', '0']);
  });

  it('marks only the nested changed pair, not the parent drawn once (#301)', () => {
    const template = document.createElement('template');
    template.innerHTML = planOfList(9)!.html;
    // `h0=b0[h1=b1 b2 h2] h3=b3`: b2 and h2 are the pair drawn whole.
    const marked = Array.from(template.content.querySelectorAll('li[data-merged-whole]'));
    expect(marked.map((li) => [li.getAttribute('data-merged-left'), li.getAttribute('data-merged-right')])).toEqual([
      ['2', null],
      [null, '2'],
    ]);
    expect(template.content.querySelector('li[data-merged-left="0"][data-merged-right="0"]')?.hasAttribute('data-merged-whole')).toBe(false);
  });

  it('pairs a task whose check changed', () => {
    expect(layout(planOfCase('task'))).toBe('b0 h0 h1=b1');
  });

  it('numbers from a start of 0 (d6 review a1)', () => {
    // `0. a / 1. b / 2. c`, b changed.
    expect(layout(planOfCase('start_zero'))).toBe('h0=b0#0 b1#1 h1#1 h2=b2#2');
  });

  it('merges an item that only gained a continuation line (d6 review a2)', () => {
    // The base item's own lines are all context — the change is on head.
    expect(layout(planOfCase('cont_ul'))).toBe('b0 h0 h1=b1');
    expect(layout(planOfCase('cont_ol'))).toBe('h0=b0#1 b1#2 h1#2');
  });

  it('keeps an insertion among multi-line numbered items as two blocks (b1)', () => {
    // Base item `2. B` (two lines) pairs with head's `2. N` by one line and
    // with `3. B` by the other — not one to one.
    expect(planOfCase('multiline_insert')).toBeNull();
  });

  it('follows the line diff among items with the same content (b2)', () => {
    // 1. a / 2. x / 3. x → 1. a / 2. x / 3. b / 4. x: the first x pairs by
    // a context line; the second x, paired with `3. b`, matches head's `4. x`.
    expect(layout(planOfCase('dup_content'))).toBe('h0=b0#1 h1=b1#2 h2#3 h3=b2·#4');
  });

  it('merges an insertion into a nested numbered list under an unchanged item', () => {
    // `2. B` with `1. x / 2. y` under it gains `w` first.
    expect(layout(planOfCase('nested_insert'))).toBe('h0=b0#1 h1=b1#2[h2#1 h3=b2·#2 h4=b3·#3]');
  });
});

describe('a merged list in the rest of the Unified layout', () => {
  const htmlOf = (b: RenderedBlock | null) => (b?.type === 'html' ? b.html : '');

  it('moves a base item drawn once onto its head twin (threads, s6 keys)', () => {
    const ref = (unitIndex: number) => ({ rowIndex: 13, side: 'left' as const, unitIndex });
    // #13: base "Pay" (unit 2) is drawn as head unit 3; base unit 0 as head 0.
    expect(unifiedRenderedUnitRef(ref(2), lists.renderedRows, lists.diffRows)).toEqual({ rowIndex: 13, side: 'right', unitIndex: 3 });
    expect(unifiedRenderedUnitRef(ref(0), lists.renderedRows, lists.diffRows)).toEqual({ rowIndex: 13, side: 'right', unitIndex: 0 });
    // #3: the changed item's base unit stays.
    expect(unifiedRenderedUnitRef({ rowIndex: 3, side: 'left', unitIndex: 1 }, lists.renderedRows, lists.diffRows)).toEqual({
      rowIndex: 3,
      side: 'left',
      unitIndex: 1,
    });
    const t = (id: string, side: 'left' | 'right') => ({ id, side }) as LineThread;
    const keys = renderedThreadUnitKeys(renderedByUnitForLayout(new Map([['13:left:2', [t('P', 'left')]]]), lists.renderedRows, lists.diffRows, true));
    expect(keys.get('P')).toBe('13:right:3');
  });

  it('leaves the base matches of items drawn once out of the navigation', () => {
    const hidden = renderedBaseHidden(lists.renderedRows, lists.diffRows, (b, t) => unitTextIndex(b, t, 'light')).get(13)!;
    const text = defaultExtractHtmlText(htmlOf(lists.renderedRows[13]!.base));
    expect(isHiddenBaseOffset(hidden, text.indexOf('Pay'))).toBe(true);
    // #3's changed base item is drawn on its own.
    const hidden3 = renderedBaseHidden(lists.renderedRows, lists.diffRows, (b, t) => unitTextIndex(b, t, 'light')).get(3)!;
    const text3 = defaultExtractHtmlText(htmlOf(lists.renderedRows[3]!.base));
    expect(isHiddenBaseOffset(hidden3, text3.indexOf('Print the label'))).toBe(false);
  });

  function mount(rowIndex: number): { root: HTMLElement; row: RenderedRow } {
    const row = lists.renderedRows[rowIndex]!;
    const root = document.createElement('div');
    root.innerHTML = planListMerge(row, lists.diffRows)!.html;
    document.body.append(root);
    return { root, row };
  }

  it('tells a nested item\'s own side on hover, not its parent\'s', () => {
    const { root } = mount(9);
    const south = Array.from(root.querySelectorAll('li')).filter((li) => li.textContent?.startsWith('South dock'));
    expect(south.map((li) => mergedUnitAt(li))).toEqual([
      { side: 'left', unit: 2 },
      { side: 'right', unit: 2 },
    ]);
    // The parent drawn once is head's.
    expect(mergedUnitAt(root.querySelector('li')!)).toEqual({ side: 'right', unit: 0 });
  });

  it('lands and highlights a match in its own item — the parent\'s own text skips its merged children', () => {
    const { root, row } = mount(9);
    const baseText = defaultExtractHtmlText(htmlOf(row.base));
    const headText = defaultExtractHtmlText(htmlOf(row.head));
    const itemOf = (target: Range | HTMLElement | null) => {
      const node = target instanceof Range ? target.startContainer : target;
      return (node instanceof Element ? node : node?.parentElement)?.closest('li');
    };
    const baseSouth = itemOf(mergedLandingTarget(root, row.base!, 'left', baseText.indexOf('South'), 'li', 'light'))!;
    expect(baseSouth.getAttribute('data-merged-left')).toBe('2');
    expect(baseSouth.hasAttribute('data-merged-right')).toBe(false);
    expect(itemOf(mergedLandingTarget(root, row.head!, 'right', headText.indexOf('closed'), 'li', 'light'))?.getAttribute('data-merged-right')).toBe('2');
    // "Office" (after the nested list) lands in its own item.
    expect(itemOf(mergedLandingTarget(root, row.head!, 'right', headText.indexOf('Office'), 'li', 'light'))?.getAttribute('data-merged-right')).toBe('3');
    // A match in "Warehouse" is the parent's own text.
    const [piece] = splitMatchByUnit(unitTextIndex(row.head!, 'li', 'light'), headText.indexOf('Warehouse'), headText.indexOf('Warehouse') + 9);
    expect(piece).toMatchObject({ unit: 0, start: 0, end: 9 });
  });

  it('resolves each item\'s URLs for its own side, a nested base item inside a head one included', () => {
    const img = (name: string) => `<img src="https://repo.serpiff.invalid/${name}.png" alt="${name}">`;
    const list = (items: string[]): RenderedBlock => ({
      type: 'html',
      html: `<ul>\n${items.join('\n')}\n</ul>\n`,
      start_line: 1,
      end_line: 3,
      units: [
        { start_line: 1, end_line: 2 },
        { start_line: 2, end_line: 2 },
        { start_line: 3, end_line: 3 },
      ],
    });
    const base = list([`<li>p ${img('p')}\n<ul>\n<li>old ${img('old')}</li>\n</ul>\n</li>`, `<li>q</li>`]);
    const head = list([`<li>p ${img('p')}\n<ul>\n<li>new ${img('new')}</li>\n</ul>\n</li>`, `<li>q</li>`]);
    const ctx = (n: number): DiffRow => ({ kind: 'context', left: { number: n, text: '' }, right: { number: n, text: '' } });
    const mod = (n: number): DiffRow => ({ kind: 'modified', left: { number: n, text: '' }, right: { number: n, text: '' } });
    const plan = planListMerge({ base, head }, [ctx(1), mod(2), ctx(3)])!;
    expect(layout(plan)).toBe('h0=b0[b1 h1] h2=b2');
    const ctxFor = (side: 'base' | 'head'): MarkdownBlockUrlContext => ({
      sessionId: 4,
      side,
      v: 'v1',
      isPullRequest: false,
      repo: null,
      sha: side,
      brokenClassNames: { broken: 'broken', label: 'brokenLabel' },
      origin: 'https://serpiff.local',
    });
    const doc = new DOMParser().parseFromString(rewriteMergedHtml(plan.html, ctxFor('base'), ctxFor('head')), 'text/html');
    const src = (alt: string) => doc.querySelector(`img[alt="${alt}"]`)?.getAttribute('src');
    expect(src('p')).toBe(blobUrl(4, 'head', 'p.png', 'v1'));
    expect(src('old')).toBe(blobUrl(4, 'base', 'old.png', 'v1'));
    expect(src('new')).toBe(blobUrl(4, 'head', 'new.png', 'v1'));
  });
});
