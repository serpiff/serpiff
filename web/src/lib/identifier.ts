// Identifier detection for M3's hover/peek UI (docs/design.md §9,
// "ホバー"). Pure and framework-free (like hunks.ts/decls.ts) so the
// actual matching rule is cheap to unit test without a real DOM.
//
// Deliberately simple: `[A-Za-z_$][A-Za-z0-9_$]*`, minus Unicode
// identifiers — out of scope per docs/design.md §9. This is Go's own
// identifier grammar (`[A-Za-z_][A-Za-z0-9_]*`) PLUS `$` (Issue #40 stage
// 2: TypeScript identifiers can contain/start with `$` — `$`, `$state`,
// `obs$`, ... — and a bare Go source file can never contain a `$` in an
// identifier position at all, so allowing it here is harmless for Go: it
// only ever matters as this module's one shared rule for both languages).
// Shiki's own token boundaries are NOT consulted (docs/design.md
// §9: "Shiki のトークン境界は使わない") — a token can split an
// identifier in ways that don't matter here (e.g. a keyword-colored
// prefix), so this always re-scans the plain line text.

import { utf16ToChar } from './charIndex';

const ID_CHAR = /[A-Za-z0-9_$]/;
const ID_START = /[A-Za-z_$]/;

/** One identifier's extent within a line. `start`/`end` are a half-open `[start, end)` range of
 * UTF-16 indexes into the line text (the DOM, pending marks, search highlight). `charStart`/`charEnd`
 * are the same range in Unicode scalars, the API's `character` (docs/design.md §8 「座標」): send
 * these to the server, never `start`/`end`. They differ on a line with an emoji before the word. */
export interface IdentAt {
  start: number;
  end: number;
  charStart: number;
  charEnd: number;
  text: string;
}

function isIdentChar(lineText: string, i: number): boolean {
  return i >= 0 && i < lineText.length && ID_CHAR.test(lineText[i]);
}

/**
 * The identifier covering the UTF-16 index `utf16Index`, or `null` if none does.
 *
 * `utf16Index` is treated as "the character AT this index" first; if that
 * position isn't an identifier character at all, it's retried as "the
 * character just BEFORE this index" — `charIndexFromPoint` (below) can
 * return either depending on which side of a character's midpoint the
 * pointer landed (a `caretRangeFromPoint`/`caretPositionFromPoint` result
 * is a caret GAP, not a character cell), and both should resolve to the
 * same identifier when the pointer is visually over its last character.
 *
 * A match starting with a digit (e.g. hovering a bare `42`) is rejected —
 * Go identifiers can't start with one, so that's a numeric literal, not an
 * identifier — even though `ID_CHAR` itself (used for the interior scan)
 * allows digits so `foo42` still matches as a whole.
 */
export function identifierAt(lineText: string, utf16Index: number): IdentAt | null {
  let index = utf16Index;
  if (!isIdentChar(lineText, index)) {
    index = utf16Index - 1;
    if (!isIdentChar(lineText, index)) return null;
  }

  let start = index;
  while (isIdentChar(lineText, start - 1)) start--;
  if (!ID_START.test(lineText[start])) return null; // a numeric literal, not an identifier

  let end = index + 1;
  while (isIdentChar(lineText, end)) end++;

  // Identifiers are ASCII, so only the text before the word can hold a surrogate pair.
  const charStart = utf16ToChar(lineText, start);
  return { start, end, charStart, charEnd: charStart + (end - start), text: lineText.slice(start, end) };
}

/**
 * The UTF-16 offset within `el`'s own rendered text that `(clientX,
 * clientY)` lands on, or `null` if the browser can't answer (no caret
 * API at all, or the point resolved outside `el` entirely) — the DOM
 * side of `identifierAt`'s UTF-16 position, so a click/hover coordinate
 * can be turned into a line-text offset.
 *
 * `el` is expected to be a single diff cell (`SplitDiff.tsx`'s `.text`
 * div) whose full text content is exactly one side's line text — Shiki
 * highlighting wraps that text in nested `<span>`s (one per token), so the
 * caret APIs' own result (a DOM node + an offset *within that node*) is
 * normalized here to an offset into `el`'s ENTIRE text content by walking
 * every text node under `el` in order and summing lengths up to the
 * matched one — that's what "そのセル内の文字 offset に正規化する"
 * (docs/design.md §9) means in practice.
 */
export function charIndexFromPoint(el: HTMLElement, clientX: number, clientY: number): number | null {
  const doc = el.ownerDocument;
  // `caretRangeFromPoint` (Chrome/Safari) and `caretPositionFromPoint`
  // (Firefox) are mutually exclusive in practice — neither is in any DOM
  // spec, both are read here as optional so this compiles without `lib.dom`
  // knowing about either.
  const docWithCaretApis = doc as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };

  let node: Node | null = null;
  let offset = 0;
  if (docWithCaretApis.caretRangeFromPoint) {
    const range = docWithCaretApis.caretRangeFromPoint(clientX, clientY);
    if (!range) return null;
    node = range.startContainer;
    offset = range.startOffset;
  } else if (docWithCaretApis.caretPositionFromPoint) {
    const pos = docWithCaretApis.caretPositionFromPoint(clientX, clientY);
    if (!pos) return null;
    node = pos.offsetNode;
    offset = pos.offset;
  } else {
    return null;
  }

  if (!node || !el.contains(node)) return null;

  if (node.nodeType !== Node.TEXT_NODE) {
    // The point landed exactly on an element boundary (e.g. the empty gap
    // between two adjacent Shiki `<span>`s) rather than inside a text
    // node — `offset` is then a CHILD index, not a char offset. Falling
    // through to "the start of whichever child that index points at" (or
    // the end of `el`'s text if it's past the last child) keeps this a
    // defined, if approximate, position instead of `null`.
    const children = node.childNodes;
    if (offset >= children.length) {
      return el.textContent?.length ?? 0;
    }
    node = children[offset];
    offset = 0;
    // A child that is itself an element (nested further) has no text of
    // its own to walk to directly — bail out to `null` rather than guess;
    // this is an extreme edge case (an empty inline element with no text
    // at all) that isn't worth chasing further.
    if (node.nodeType !== Node.TEXT_NODE) return null;
  }

  let total = 0;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let current: Node | null;
  while ((current = walker.nextNode())) {
    if (current === node) return total + offset;
    total += current.textContent?.length ?? 0;
  }
  return null; // `node` wasn't actually a descendant text node of `el` — shouldn't happen given the `el.contains` check above.
}
