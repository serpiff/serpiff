// docs/design.md §19 "語単位の差分" (#88): the DOM half — a drawn unit's own
// text and its per-character format keys (what `lib/renderedInlineDiff.ts`
// compares; §19 "書式の違い", #302), and the `Range`s of the changed parts of
// it for the `serpiff-inline-*` highlights.

import { ownerUnit } from '../../lib/renderedMerge';
import { IMAGE_ALT_ATTR, IMAGE_KEY_ATTR, IMAGE_TITLE_ATTR, LINK_KEY_ATTR } from '../../lib/markdownUrls';
import { lineDiffCached, proseDiffCached } from '../../lib/renderedInlineDiff';
import { PROSE_MAX_LENGTH, type InlineRange } from '../../lib/inlineDiff';
import { collectTextNodes } from './renderedDiffDom';

/** One own text node of a unit and where it sits in the unit's joined text. */
export interface UnitTextSegment {
  node: Text;
  start: number;
  end: number;
}

export interface UnitText {
  text: string;
  segments: UnitTextSegment[];
  /** The unit's own images and checkboxes, each one character of `text` (`[start, end)`). */
  images: UnitImage[];
  /** One format key per UTF-16 unit of `text` (docs/design.md §19 "書式の
   * 違い", #302; `text.length` of them): the formatting elements around the
   * character, the link target, an image's alt and title. The empty string `''`
   * for plain text and for a separator. */
  formats: string[];
}

/** One own image of a unit (docs/design.md §19 "画像の印", #649) and the
 * character standing for it in the unit's joined text. */
export interface UnitImage {
  el: Element;
  start: number;
  end: number;
}

/** What marks an image element: an `<img>`, or a broken-image placeholder
 * (`lib/markdownUrls.ts`'s `buildBrokenImagePlaceholder`, which carries the
 * replaced image's key). */
export const IMAGE_SELECTOR = `img, [${IMAGE_KEY_ATTR}]`;

/** A task list's checkbox (comrak's tasklist): stands in the text like an
 * image (§19 "書式の違い"), so an unchecked → checked item is not a pair with
 * nothing to show. */
export const CHECKBOX_SELECTOR = 'input[type="checkbox"]';

/** The key a checkbox is assigned a character by (never a real image key). */
const CHECKBOX_KEY = '\0checkbox';

/** The first code point of the supplementary private use area: image `n`'s
 * character is this + `n`. Two UTF-16 units each, one token for `tokenize`. */
const IMAGE_CHAR_BASE = 0xf0000;

/** An image's key: its repo path (the same file at the two commits has two
 * blob URLs), else the `src` as written; a placeholder carries its replaced
 * image's key. */
export function imageKey(el: Element): string {
  return el.getAttribute(IMAGE_KEY_ATTR) ?? el.getAttribute('data-serpiff-repo-path') ?? el.getAttribute('src') ?? '';
}

/** Assigns an image key its character, shared by the two units of a pair so
 * the same image is the same character on both sides. */
export class ImageChars {
  private readonly chars = new Map<string, string>();
  charOf(key: string): string {
    let c = this.chars.get(key);
    if (c === undefined) {
      c = String.fromCodePoint(IMAGE_CHAR_BASE + this.chars.size);
      this.chars.set(key, c);
    }
    return c;
  }
}

/** The elements whose presence around a character is its format (docs/design.md
 * §19 "書式の違い", #302). Any other element (an attribute-less `<span>` the
 * WebKit anonymous-block workaround adds, `p`, `td`, ...) is not. */
const FORMAT_SELECTOR = 'strong, b, em, i, code, del, s, strike, ins, u, sup, sub, kbd, a';

/** One formatting element's part of a format key. A link carries its target:
 * the repository path and fragment before the `href` was rewritten (the
 * rewritten one holds a per-side sha), else the `href` as written. The
 * `repo:` / `href:` prefix keeps the two kinds apart. */
function formatPartOf(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (tag !== 'a') return tag;
  const repo = el.getAttribute(LINK_KEY_ATTR);
  return repo !== null ? `a repo:${repo}` : `a href:${el.getAttribute('href') ?? ''}`;
}

/** The format key of text or an image under `from` inside `unit` (`unit`
 * itself excluded): the formatting ancestors, outermost first, as a JSON
 * array (no part can run into another); `''` with none. `extra` is the
 * image's own part. */
function formatKeyOf(from: Element | null, unit: Element, extra?: string): string {
  const parts: string[] = [];
  for (let e = from; e && e !== unit; e = e.parentElement) {
    if (e.matches(FORMAT_SELECTOR)) parts.push(formatPartOf(e));
  }
  parts.reverse();
  if (extra !== undefined) parts.push(extra);
  return parts.length === 0 ? '' : JSON.stringify(parts);
}

/** An image's part of a format key: its alt and title (a placeholder keeps
 * the replaced `<img>`'s own in data attributes); a checkbox's checked state. */
function imageFormatPart(image: Element): string {
  if (image.matches(CHECKBOX_SELECTOR)) return `checkbox:${image.hasAttribute('checked') ? 'checked' : ''}`;
  if (image.hasAttribute(IMAGE_KEY_ATTR)) {
    return `img:${JSON.stringify([image.getAttribute(IMAGE_ALT_ATTR) ?? '', image.getAttribute(IMAGE_TITLE_ATTR) ?? ''])}`;
  }
  return `img:${JSON.stringify([image.getAttribute('alt') ?? '', image.getAttribute('title') ?? ''])}`;
}

/** Between the texts of two cells or block elements (kept apart, or the last
 * word of one and the first of the next would read as one word). */
const BLOCK_SELECTOR = 'td, th, p, li, blockquote, h1, h2, h3, h4, h5, h6, pre, div, dd, dt, figcaption';
const CELL_SEPARATOR = '\n';

/**
 * `el`'s own text: its own text nodes (not a nested unit's, not the
 * whitespace between rows/items — `ownTextNodes`; a paragraph, heading or
 * quote is one unit, all its text) joined in order, table cells apart. Its
 * own images (not a nested unit's) stand in the text as one character each
 * (`chars`, shared with the other unit of a pair), never in a `segment`.
 */
export function unitOwnText(el: Element, chars: ImageChars = new ImageChars()): UnitText {
  const tag = el.tagName === 'LI' ? 'li' : el.tagName === 'TR' ? 'tr' : null;
  let text = '';
  const segments: UnitTextSegment[] = [];
  const images: UnitImage[] = [];
  const formats: string[] = [];
  // Brings `formats` to `text`'s length with `key` for each new unit.
  const fill = (key: string) => {
    while (formats.length < text.length) formats.push(key);
  };
  let prevBlock: Element | null = null;
  let any = false;
  const place = (at: Element | null) => {
    const block = at?.closest(BLOCK_SELECTOR) ?? null;
    if (any && block !== prevBlock) {
      text += CELL_SEPARATOR;
      fill('');
    }
    prevBlock = block;
    any = true;
  };
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let n: Node | null;
  while ((n = walker.nextNode())) {
    if (n.nodeType === Node.TEXT_NODE) {
      const node = n as Text;
      if (node.data.length === 0) continue;
      if (tag && ownerUnit(node, tag) !== el) continue;
      place(node.parentElement);
      segments.push({ node, start: text.length, end: text.length + node.data.length });
      text += node.data;
      fill(formatKeyOf(node.parentElement, el));
    } else if ((n as Element).matches(IMAGE_SELECTOR) || (n as Element).matches(CHECKBOX_SELECTOR)) {
      const image = n as Element;
      if (tag && ownerUnit(image, tag) !== el) continue;
      place(image.parentElement);
      const c = chars.charOf(image.matches(CHECKBOX_SELECTOR) ? CHECKBOX_KEY : imageKey(image));
      images.push({ el: image, start: text.length, end: text.length + c.length });
      text += c;
      fill(formatKeyOf(image.parentElement, el, imageFormatPart(image)));
    }
  }
  return { text, segments, images, formats };
}

/** `el`'s own images (not a nested unit's) — what a whole-unit tint marks. */
export function unitOwnImages(el: Element): Element[] {
  const all = el.querySelectorAll(IMAGE_SELECTOR);
  if (all.length === 0) return [];
  const tag = el.tagName === 'LI' ? 'li' : el.tagName === 'TR' ? 'tr' : null;
  return Array.from(all).filter((img) => !tag || ownerUnit(img, tag) === el);
}

/** A `Range` per own text node `ranges` (offsets into the joined text)
 * touch, each covering only that node's part — a changed range across a
 * nested unit's text doesn't paint it. */
export function rangesOverSegments(segments: readonly UnitTextSegment[], ranges: readonly InlineRange[]): Range[] {
  const out: Range[] = [];
  for (const r of ranges) {
    for (const seg of segments) {
      const start = Math.max(r.start, seg.start);
      const end = Math.min(r.end, seg.end);
      if (start >= end) continue;
      const range = seg.node.ownerDocument.createRange();
      range.setStart(seg.node, start - seg.start);
      range.setEnd(seg.node, end - seg.start);
      out.push(range);
    }
  }
  return out;
}

export interface PairedRanges {
  removed: Range[];
  added: Range[];
  /** The images and task-list checkboxes inside a changed range, to frame. */
  removedImages: Element[];
  addedImages: Element[];
}

/** The compared pair: the ranges to paint (none when only whitespace differs
 * — a rewrap — and no format does either: the units are still a pair), and the
 * images inside a changed range (to outline — never part of a `Range`), or
 * `null` (paint both units whole, as a changed unit is otherwise). */
export function pairedInlineRanges(baseEl: Element, headEl: Element): PairedRanges | null {
  const chars = new ImageChars();
  const base = unitOwnText(baseEl, chars);
  const head = unitOwnText(headEl, chars);
  // Out of range: no pair, and no memo key built from the long texts.
  if (base.text.length >= PROSE_MAX_LENGTH || head.text.length >= PROSE_MAX_LENGTH) return null;
  const diff = proseDiffCached(base.text, head.text, base.formats, head.formats);
  if (!diff) return null;
  return {
    removed: rangesOverSegments(base.segments, diff.left),
    added: rangesOverSegments(head.segments, diff.right),
    removedImages: imagesInRanges(base.images, diff.left),
    addedImages: imagesInRanges(head.images, diff.right),
  };
}

/** The images whose character overlaps a changed range. */
function imagesInRanges(images: readonly UnitImage[], ranges: readonly InlineRange[]): Element[] {
  return images.filter((img) => ranges.some((r) => r.start < img.end && img.start < r.end)).map((img) => img.el);
}

/** A code line element's own text (`ShikiCode`'s `[data-line]` div — the
 * text as drawn, so no indentation stripped from the block's source text
 * can shift an offset). */
export function codeLineText(el: Element): UnitText {
  let text = '';
  const segments: UnitTextSegment[] = [];
  for (const node of collectTextNodes(el).nodes) {
    if (node.data.length === 0) continue;
    segments.push({ node, start: text.length, end: text.length + node.data.length });
    text += node.data;
  }
  return { text, segments, images: [], formats: [] };
}

/** {@link pairedInlineRanges} for two code lines: raw's line rule
 * (`inlineDiff`), or `null` (paint both lines whole) when it finds no pair
 * or no changed range on either side. Text inside a search match's `<mark>`
 * gets no range (`::highlight()` paints over an element's background, which
 * would hide the match): the offsets are over all the text, the ranges are
 * cut around the marks. */
export function pairedCodeLineRanges(baseEl: Element, headEl: Element): PairedRanges | null {
  const base = codeLineText(baseEl);
  const head = codeLineText(headEl);
  const diff = lineDiffCached(base.text, head.text);
  if (!diff || (diff.left.length === 0 && diff.right.length === 0)) return null;
  const unmarked = (segments: UnitTextSegment[]) => segments.filter((seg) => !seg.node.parentElement?.closest('mark'));
  return {
    removed: rangesOverSegments(unmarked(base.segments), diff.left),
    added: rangesOverSegments(unmarked(head.segments), diff.right),
    removedImages: [],
    addedImages: [],
  };
}
