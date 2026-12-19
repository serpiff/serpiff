// DOM-measurement helpers for `RenderedDiff.tsx` (M4 "Markdown" k3 stage b,
// #37, docs/design.md §19, decision b5) — split out (M4 review fix n7) since
// `RenderedDiff.tsx` itself was getting long. Framework-free (no React),
// like `lib/renderedComments.ts`, but these work with live DOM nodes rather
// than line numbers, so they stay a sibling of the component rather than
// moving into `lib/`.

import type { RenderedBlock } from '../../api/types';
import { locateTextOffset } from '../../lib/renderedSearch';
import mdStyles from '../Markdown/Markdown.module.css';

/**
 * `data-sourcepos`'s own `L:C-L:C` format (comrak) — only the start line is
 * ever needed here (docs/design.md §19, decision b5: matching a unit's OWN
 * `start_line`).
 */
export function parseSourceposStartLine(value: string): number | null {
  const dash = value.indexOf('-');
  const startPart = dash === -1 ? value : value.slice(0, dash);
  const line = Number(startPart.split(':')[0]);
  return Number.isFinite(line) ? line : null;
}

/**
 * Finds unit `unitIndex`'s own DOM element within `outer` (the side's
 * rendered root — the `.html` content div for an `html` block, or the
 * `<code>` element for a `code` block, `Pane`'s own refs in
 * `RenderedDiff.tsx`) — the DOM-measurement half of docs/design.md §19,
 * decision b5. Purely for VISUAL positioning (a comment mark's/popover's/
 * highlight's top offset) — `data-sourcepos` is only ever a hint (a comment
 * author's own raw HTML, `render.r#unsafe`, could carry a spoofed one —
 * §19's own caveat at the top of that section): this never decides WHICH
 * unit a comment attaches to (`lib/renderedComments.ts`'s line-range math
 * already decided that), only where to draw something once the unit is
 * already chosen. Returns `null` when nothing matches — every caller falls
 * back to the pane's own top/left/width in that case, per the design's own
 * instruction.
 */
export function locateUnitElement(outer: HTMLElement | null, block: RenderedBlock, unitIndex: number): HTMLElement | null {
  if (!outer) return null;
  const unit = block.units[unitIndex];
  if (!unit) return null;
  if (block.type === 'code') {
    // M4 #128, docs/design.md §19 "mermaid": a mermaid block's own single
    // unit spans the WHOLE block (`lib/renderedComments.ts`'s
    // `collapseMermaidUnits`), and `outer` itself (the `<code>` ref
    // `CodeBlockPane` attaches — a STABLE
    // element that never remounts across the block's own loading → ready/
    // error transitions, unlike anything `Mermaid/MermaidDiagram.tsx` draws
    // inside it) already covers exactly that whole block in every one of
    // those states: the plain code fallback (loading/error) fills it edge
    // to edge, and so does the `<img>` once ready. Returning `outer` itself
    // — rather than hunting for one particular `data-line` child — means
    // the tint/"+"-strip extents/popover position never depend on which of
    // those states happens to be showing right now, and never lag behind a
    // state change the way relying on a child element's DOM node identity
    // would (the img swapping in doesn't retag `data-unit-index`/tint until
    // a `ResizeObserver` fires next, since `measure`'s own per-unit loop
    // only re-runs on ITS OWN triggers, not on `MermaidDiagram`'s).
    // `ShikiCode`'s own per-line `data-line` (its `firstLine` prop) is what
    // every OTHER (non-mermaid) code block still uses, one `Unit` per line.
    if (block.lang === 'mermaid') return outer;
    return outer.querySelector<HTMLElement>(`[data-line="${unit.start_line}"]`);
  }
  // `outer` here is the `.html` content div, whose sole child IS the
  // block's own root element (comrak renders exactly one top-level element
  // per `Block`) — a `<ul>`/`<ol>` (a list) or `<table>` (a table) means
  // EACH item/row is its own unit; anything else (a paragraph, a heading,
  // a blockquote, ...) is a single whole-block unit. Found via the actual
  // rendered TAG, not `block.units.length === 1` (a fix from this same
  // review round, d1-d4: a list with exactly ONE item, or a table with
  // only a header row, also has `units.length === 1`, which the old check
  // couldn't tell apart from a genuinely non-list/table block — it tagged
  // the whole `<ul>`/`<table>` instead of the single `<li>`/`<tr>`, which
  // happened to still hover-delegate correctly, by coincidence, but
  // measured the wrong element's own box).
  const root = (outer.firstElementChild as HTMLElement | null) ?? outer;
  if (root.tagName !== 'UL' && root.tagName !== 'OL' && root.tagName !== 'TABLE') {
    return root;
  }
  // A list or a table: the `li`/`tr` whose OWN `data-sourcepos` start line
  // matches this unit's — never assumed positional (a nested raw-HTML
  // element inside another item could otherwise throw off a plain index).
  const candidates = outer.querySelectorAll<HTMLElement>('li[data-sourcepos], tr[data-sourcepos]');
  for (const el of candidates) {
    const sp = el.getAttribute('data-sourcepos');
    if (sp !== null && parseSourceposStartLine(sp) === unit.start_line) return el;
  }
  return null;
}

/** The `.html` content div `<Markdown>` renders one level below whatever
 * `RenderedDiff.tsx`'s `HtmlBlockPane` attaches its own wrapper ref to. */
export function htmlContainerOf(wrapper: HTMLElement | null): HTMLElement | null {
  return wrapper?.querySelector<HTMLElement>(`.${mdStyles.html}`) ?? null;
}

/** Resolves `Pane`'s own ref (the `<code>` element for a code block, or the
 * wrapping div for an html block) down to what {@link locateUnitElement}
 * actually expects as `outer`. */
export function outerContainerFor(block: RenderedBlock, ref: HTMLElement | null): HTMLElement | null {
  return block.type === 'code' ? ref : htmlContainerOf(ref);
}

/**
 * `rect`'s top/left, relative to `originEl`'s own CONTENT edge (not its
 * border-box, which `getBoundingClientRect` itself reports) — the "1px
 * offset" fix: an absolutely-positioned child's `top`/`left` are resolved
 * against its nearest positioned ancestor's PADDING edge (the CSS spec),
 * not the border-box `getBoundingClientRect` measures from, so a `top: N`
 * computed as a plain `rect.top - originRect.top` lands `N + borderTopWidth`
 * down whenever that ancestor (`.row`, which has a 1px `border-top`) has a
 * border at all. Subtracting `clientTop`/`clientLeft` (the border width, 0
 * when there is none) corrects for that — used for EVERY overlay
 * `RenderedDiff.tsx` positions (`.markLaneLeft`/`.markLaneRight`/`.pane`/
 * `.popover`'s own `top`/`left` all happen to share `.row`'s content edge as
 * their own origin too, since none of `.markLaneLeft`/`.markLaneRight`/
 * `.pane` carries its own border or margin — so one shared helper, one
 * shared origin, is correct for all of them).
 */
export function relativeTopLeft(rect: DOMRect, originRect: DOMRect, originEl: HTMLElement): { top: number; left: number } {
  return { top: rect.top - originRect.top - originEl.clientTop, left: rect.left - originRect.left - originEl.clientLeft };
}

/** The first Text node under `el` (document order) with something other than
 * whitespace in it that `accept` takes (default: any) — the node
 * {@link firstLineRect} measures; `null` when there is none (an image-only
 * unit, say). */
export function firstNonBlankTextNode(el: HTMLElement, accept: (text: Text) => boolean = () => true): Text | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const node = n as Text;
    if (node.data.trim() !== '' && accept(node)) return node;
  }
  return null;
}

/** {@link firstNonBlankTextNode} that also has a layout box — its first rect
 * is taller than 0 (a `display: none` text has none, and is skipped). */
function firstTextRect(el: HTMLElement): DOMRect | null {
  let found: DOMRect | null = null;
  firstNonBlankTextNode(el, (node) => {
    try {
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getClientRects()[0];
      if (rect && rect.height > 0) found = rect;
    } catch {
      // Not measurable: try the next one.
    }
    return found !== null;
  });
  return found;
}

/**
 * The viewport-space top/height of `el`'s own FIRST LINE BOX — M4 review
 * fix d3: the "+" (and a comment mark, and the #489 sign) centers on this,
 * not on `el`'s whole (possibly multi-line, e.g. a paragraph) height, and
 * not just flush against `el`'s own top edge either. A heading's line box is
 * taller than body text's (bigger font, its own `line-height`), so a single
 * fixed pixel offset can't center both.
 *
 * The rect is that of the FIRST non-blank Text node that has a layout box
 * ({@link firstNonBlankTextNode}): `getClientRects()[0]` of a `Range` over
 * that text is exactly the first line, whether `el` is one line or wraps. A
 * `Range` over `el`'s whole contents is NOT used — for a blockquote or a loose
 * list item (`<blockquote><p>…</p></blockquote>`, `<li><p>…</p></li>`) its
 * first rect is the child paragraph's own full box, which put the centre at
 * the paragraph's middle. When the first line holds a large inline image
 * before the text, the text's rect is what is measured, so the centre sits
 * lower in that line (not fixed). `tr` is special-cased to its own first
 * cell: table cells are their own formatting contexts.
 *
 * Falls back to the element's own computed `line-height` (or a `1.2 ×
 * font-size` estimate when it's the keyword `normal`), anchored at `el`'s
 * own top — for a unit with no measurable text (an image-only one, an empty
 * element) and for a ready mermaid diagram's `<code>` (M4 #128,
 * docs/design.md §19 "mermaid"): a single `<img>` is one atomic inline
 * object, whose rect would be the image's FULL box, so it is detected
 * structurally (an element whose sole child is an `<img>`) and measured by
 * the estimate, flush with its top edge; never throws.
 */
export function firstLineRect(el: HTMLElement): { top: number; height: number } {
  const target = el.tagName === 'TR' ? (el.querySelector<HTMLElement>('td, th') ?? el) : el;
  const isSoleImage =
    target.childElementCount === 1 && target.firstElementChild?.tagName === 'IMG' && !target.textContent?.trim();
  const first = isSoleImage ? null : firstTextRect(target);
  if (first) return { top: first.top, height: first.height };
  const style = getComputedStyle(el);
  let lineHeight = parseFloat(style.lineHeight);
  if (!Number.isFinite(lineHeight)) {
    lineHeight = (parseFloat(style.fontSize) || 14) * 1.2;
  }
  const elRect = el.getBoundingClientRect();
  return { top: elRect.top, height: Math.min(lineHeight, elRect.height || lineHeight) };
}

/** Every descendant Text node of a container, in document order, alongside
 * each one's own `.data.length` — {@link collectTextNodes}'s result, and
 * what {@link rangeFromTextNodes}/{@link caretFromTextNodes} take instead of
 * a container element, so a caller measuring several matches against the
 * SAME container only walks its DOM once. */
export interface TextNodeIndex {
  nodes: Text[];
  lengths: number[];
}

/**
 * Every descendant Text node of `container`, in document order, alongside
 * its own `.data.length` — the DOM half of
 * {@link import('../../lib/renderedSearch').locateTextOffset}'s pure offset
 * math: this order/lengths are exactly what `lib/search.ts`'s
 * `defaultExtractHtmlText` counted through (`template.content.textContent`
 * concatenates the very same nodes, in the very same order), so an offset
 * computed against one is valid against the other.
 *
 * Exported so a caller measuring MULTIPLE matches/positions against the
 * same block — `RenderedDiff.tsx`'s own `measure()` — can collect it ONCE
 * per block/side per pass, rather than re-walking this same container's
 * whole text-node tree from scratch for every match, and reuse it via
 * {@link rangeFromTextNodes}/{@link caretFromTextNodes} instead.
 */
export function collectTextNodes(container: Node): TextNodeIndex {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) nodes.push(n as Text);
  return { nodes, lengths: nodes.map((t) => t.data.length) };
}

/**
 * A `Range` spanning `[start, end)` (UTF-16 offsets into the flattened text
 * `index` was built from — {@link collectTextNodes}'s own doc — the same
 * space `lib/search.ts`'s `RenderedFileMatch` `start`/`end` are in for an
 * `html` block) — the DOM half of highlighting a Markdown
 * match that lives inside sanitized `dangerouslySetInnerHTML` content,
 * which can't be wrapped in a React `<mark>` the way a raw/code-block match
 * is. `start` resolves to the START of whatever node an exact boundary
 * falls on, `end` to the END of it (`locateTextOffset`'s own
 * `boundary` param) — the ordinary "outer" rule for a two-point range, so a
 * match that happens to butt up against a node boundary still includes the
 * WHOLE of what it matched rather than losing a node's worth of it either
 * side. `null` when either boundary doesn't resolve (`locateTextOffset`'s
 * own doc: an out-of-range/stale offset, or no text at all) — every caller
 * treats that as "nothing to draw", not an error.
 */
export function rangeFromTextNodes(index: TextNodeIndex, start: number, end: number): Range | null {
  const startPos = locateTextOffset(index.lengths, start, 'start');
  const endPos = locateTextOffset(index.lengths, end, 'end');
  if (!startPos || !endPos) return null;
  const range = document.createRange();
  range.setStart(index.nodes[startPos.nodeIndex]!, startPos.offsetInNode);
  range.setEnd(index.nodes[endPos.nodeIndex]!, endPos.offsetInNode);
  return range;
}

/**
 * A zero-width `Range` collapsed exactly at UTF-16 offset `offset` — both
 * boundaries resolved via `locateTextOffset`'s `'start'` rule, so
 * `setStart`/`setEnd` always land on the exact SAME DOM position (mixing
 * `'start'`'s "prefer the next node" and `'end'`'s "prefer the previous
 * node" for the two ends of a single point could otherwise resolve them to
 * two DIFFERENT, DOM-order-inverted positions right at a node boundary).
 * `RenderedDiff.tsx`'s row-anchor landing only needs a vertical position to
 * align under the header (`Range` implements
 * `getBoundingClientRect()`/`getClientRects()`, giving a caret-height rect
 * even when collapsed) — not the match's full extent, which `measure()`'s
 * own highlight boxes (via {@link rangeFromTextNodes}, given the match's
 * real `end` too) already draw separately.
 */
export function caretFromTextNodes(index: TextNodeIndex, offset: number): Range | null {
  const pos = locateTextOffset(index.lengths, offset, 'start');
  if (!pos) return null;
  const range = document.createRange();
  range.setStart(index.nodes[pos.nodeIndex]!, pos.offsetInNode);
  range.setEnd(index.nodes[pos.nodeIndex]!, pos.offsetInNode);
  return range;
}

/** {@link caretFromTextNodes}, collecting `container`'s own text nodes
 * first — the single-shot convenience wrapper for a caller that only needs
 * ONE caret from this container. Recomputed from scratch on every call,
 * never cached: a stale call against a container that's since
 * unmounted/changed just fails to find matching text nodes rather than
 * returning a dangling `Range` into detached DOM — safe for
 * `RenderedDiff.tsx`'s own row-anchor landing effect, whose
 * `alignUnderHeader` re-invokes its getter fresh on every animation-frame
 * pass. */
export function caretAt(container: HTMLElement, offset: number): Range | null {
  return caretFromTextNodes(collectTextNodes(container), offset);
}

/** A rendered diff's sign box height, in px — `RenderedDiff.module.css`'s
 * `.unitSign`, kept in sync by eye (same as the "+" / mark sizes). */
export const RENDERED_SIGN_SIZE_PX = 16;

/**
 * Issue #489 (docs/design.md §2 "色覚への配慮" "描画した Markdown"): the
 * `top` of a changed unit's `+` / `-` sign, relative to the pane (`paneRect`
 * and `paneClientTop`, measured once per side by the caller; an absolutely
 * positioned child resolves against the pane's padding edge, so its own
 * border is left out) — the sign box centred on the unit's first line
 * (`firstLineRect`).
 */
export function signTopInPane(el: HTMLElement, paneRect: DOMRect, paneClientTop: number): number {
  const line1 = firstLineRect(el);
  return line1.top + line1.height / 2 - paneRect.top - paneClientTop - RENDERED_SIGN_SIZE_PX / 2;
}

/**
 * Issue #520, #301 (docs/design.md §19 "語単位の差分" "見た目"): the
 * `top` / `height` segments of a word-compared unit's line, relative to the
 * pane's padding edge (the same basis as `signTopInPane`) — the unit's whole
 * border box, so a table row (`tr`) gets its full height too. A list item
 * (`li`) leaves out the vertical extent of its nested lists (the outermost
 * `ul` / `ol` inside it): the line says "this unit changed", and must not
 * run on beside children that did not. That is usually one segment (item top
 * to the nested list's top), two for a loose item with a paragraph after the
 * nested list; a segment of no height is dropped. Other units (a quote's
 * lists included) keep the whole box. A list inside a quote (or anything
 * else) within the item is a nested unit too, so it is left out as well. An
 * item drawn whole with its nested lists as one side's (`data-merged-whole`,
 * a Unified merged list's changed pair, #301) keeps the whole box. A list
 * not displayed (`checkVisibility()`, else no client rects: `display: none`,
 * a closed `details`) or with no height leaves nothing out, and a segment under half a pixel is dropped.
 */
export function unitLineSegmentsInPane(
  el: HTMLElement,
  paneRect: DOMRect,
  paneClientTop: number,
): Array<{ top: number; height: number }> {
  const r = el.getBoundingClientRect();
  const base = paneRect.top + paneClientTop;
  const holes: Array<{ top: number; bottom: number }> = [];
  if (el.tagName === 'LI' && !el.closest('[data-merged-whole]')) {
    for (const list of el.querySelectorAll('ul, ol')) {
      // Outermost only: its nearest list ancestor is not inside this item.
      const outer = list.parentElement?.closest('ul, ol') ?? null;
      if (outer && el.contains(outer)) continue;
      // Not displayed: `checkVisibility` also sees a closed `details`
      // (hidden by `content-visibility`, which still returns rects).
      if (typeof list.checkVisibility === 'function' ? !list.checkVisibility() : list.getClientRects().length === 0) continue;
      const lr = list.getBoundingClientRect();
      if (lr.height <= 0) continue;
      holes.push({ top: lr.top, bottom: lr.bottom });
    }
    holes.sort((a, b) => a.top - b.top);
  }
  const out: Array<{ top: number; height: number }> = [];
  let cursor = r.top;
  for (const h of holes) {
    if (h.top - cursor >= 0.5) out.push({ top: cursor - base, height: h.top - cursor });
    cursor = Math.max(cursor, h.bottom);
  }
  if (r.bottom - cursor >= 0.5) out.push({ top: cursor - base, height: r.bottom - cursor });
  return out;
}
