import { useEffect } from 'react';

import { isTypingTarget } from './typingTarget';

/**
 * Copying only the side a selection started on (docs/design.md §2「選択とコピー」,
 * Issue #958). WebKit puts the other column, the line numbers and the signs into
 * a multi-line copy, and `user-select: none` does not stop it, so the copied text
 * is assembled here from the DOM instead.
 *
 * Markers (CSS Modules hash the class names, so the DOM is found by attributes):
 * - a text cell carries `data-copy-side="left" | "right" | "unified"`, plus
 *   `data-copy-empty` when it is the blank half of a one-sided row;
 * - the element wrapping the side cells carries `data-copy-holds` (Unified's
 *   `.unifiedPanes`), so CSS can skip it without `:has()`;
 * - a `mousedown` on such a cell stores its side on the file's grid as
 *   `data-select-side` (every other `mousedown` removes it).
 */

export type CopySide = 'left' | 'right' | 'unified';

/** The cell attribute and the grid attribute (the CSS reads them too). */
export const COPY_SIDE_ATTR = 'data-copy-side';
export const COPY_EMPTY_ATTR = 'data-copy-empty';
export const SELECT_SIDE_ATTR = 'data-select-side';
/** On a rendered Markdown pane (a `data-copy-side` cell whose text is built from its DOM, not from `Range.toString()`). */
export const COPY_RENDERED_ATTR = 'data-copy-rendered';
/** On something inside a row that is not text of the document (the comment popover). */
export const COPY_SKIP_ATTR = 'data-copy-skip';
/** On the element that wraps a side's cells (the rendered diff's Unified `.unifiedPanes`); CSS leaves it out when it clears the selection colour. */
export const COPY_HOLDS_ATTR = 'data-copy-holds';

/** Reads the text of a laid-out element; `el.innerText` unless a test supplies another. */
export type InnerText = (el: HTMLElement) => string;
const DEFAULT_INNER_TEXT: InnerText = (el) => el.innerText;

/** What a copy puts on the clipboard. `html` is set only for rendered Markdown. */
export type CopyContent = { text: string; html: string | null };

/** The file's grid, and the peek wrapper whose insides are left to the default copy. */
/** `data-diff-grid`: Split / Unified raw rows; `data-rendered-grid`: the rendered Markdown diff (§19). */
export const GRID_SELECTOR = '[data-diff-grid], [data-rendered-grid]';
const PEEK_SELECTOR = '[data-peek-row]';

function isCopySide(v: string | null): v is CopySide {
  return v === 'left' || v === 'right' || v === 'unified';
}

/**
 * `mousedown` (one capture listener on the document): forgets every recorded
 * side, then remembers the side of the text cell the press landed on in that
 * cell's grid. A press anywhere else (numbers, signs, gaps, cards, peeks,
 * `DeclControls`, a file header, another grid, the sidebar) leaves nothing
 * recorded. The value stays until the next press, because `copy` comes after
 * the selection is finished. Only the left button counts, and Shift+click
 * (extends the selection) and Ctrl+click (macOS context menu) change nothing.
 */
export function recordSelectSide(
  e: { button: number; shiftKey?: boolean; ctrlKey?: boolean; target: EventTarget | null },
  root: ParentNode = document,
): void {
  if (e.button !== 0 || e.shiftKey || e.ctrlKey) return;
  for (const g of root.querySelectorAll(`[${SELECT_SIDE_ATTR}]`)) g.removeAttribute(SELECT_SIDE_ATTR);
  const target = e.target instanceof Element ? e.target : null;
  const cell = target?.closest(`[${COPY_SIDE_ATTR}]`) ?? null;
  if (!cell || cell.closest(PEEK_SELECTOR)) return;
  const side = cell.getAttribute(COPY_SIDE_ATTR);
  const grid = cell.closest(GRID_SELECTOR);
  if (grid && isCopySide(side)) grid.setAttribute(SELECT_SIDE_ATTR, side);
}

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

/** The grid a range end is in, or null when it is in a peek / outside any grid. */
function gridOfEnd(node: Node): Element | null {
  const el = elementOf(node);
  if (!el || el.closest(PEEK_SELECTOR)) return null;
  return el.closest(GRID_SELECTOR);
}

/**
 * The text to put on the clipboard for `range`, or null to leave the default
 * copy alone (no side recorded, the ends in different files, an end inside a
 * peek, nothing of that side in the range).
 *
 * The cells of the recorded side that the range touches are joined by `\n`, each
 * cut to its overlap with the range. An empty line is an empty line; the blank
 * half of a one-sided row is skipped. `cellSelector` picks the cells of a side
 * (a different renderer can reuse this with its own cells).
 */
export function copyTextForSide(range: Range, cellSelector?: (side: CopySide) => string): string | null {
  return copyContentForSide(range, cellSelector)?.text ?? null;
}

/**
 * `copyTextForSide` plus the HTML of rendered Markdown panes. A rendered pane
 * (`data-copy-rendered`) holds paragraphs, lists and code blocks, so its piece
 * is the range's overlap cloned, stripped of `aria-hidden` things, buttons and
 * `data-copy-skip` cards, put in an off-screen element and read with
 * `innerText` (which keeps the line breaks the layout makes). Pieces are joined
 * by `\n`.
 */
export function copyContentForSide(
  range: Range,
  cellSelector: (side: CopySide) => string = (side) => `[${COPY_SIDE_ATTR}="${side}"]:not([${COPY_EMPTY_ATTR}])`,
  innerText: InnerText = DEFAULT_INNER_TEXT,
): CopyContent | null {
  if (range.collapsed) return null;
  const grid = gridOfEnd(range.startContainer);
  if (!grid || grid !== gridOfEnd(range.endContainer)) return null;
  const side = grid.getAttribute(SELECT_SIDE_ATTR);
  if (!isCopySide(side)) return null;

  const lines: string[] = [];
  const htmls: string[] = [];
  let rendered = false;
  const pushRendered = (part: Range, cell: Element) => {
    const piece = renderedPiece(part, cell.ownerDocument, innerText);
    // An overlap with no text (only an image, an `<hr>`) still has elements to paste as HTML.
    if (piece.text === '' && piece.html === '') return;
    rendered = true;
    if (piece.text !== '') lines.push(piece.text);
    htmls.push(piece.html);
  };
  for (const cell of grid.querySelectorAll(cellSelector(side))) {
    if (cell.closest(PEEK_SELECTOR)) continue;
    const isRendered = cell.hasAttribute(COPY_RENDERED_ATTR);
    if (range.intersectsNode(cell)) {
      const part = clipped(range, cell);
      if (isRendered) {
        pushRendered(part, cell);
        continue;
      }
      const text = part.toString();
      if (text === '') {
        // Touching a non-empty cell's edge selects none of it; an empty line
        // counts unless the range ends right at its start (a triple click
        // that stops at the next line's head).
        if ((cell.textContent ?? '') !== '') continue;
        const upTo = cell.ownerDocument.createRange();
        upTo.setStart(cell, 0);
        upTo.setEnd(range.endContainer, range.endOffset);
        if (upTo.collapsed) continue;
      }
      lines.push(text);
      continue;
    }
    // The range has an end inside the other column's text of this cell's row
    // (drag from the right text to a left one): the row is part of the
    // selection, so take its cell of the recorded side whole. An end in a
    // number, sign or `DeclControls` of the row does not count, nor does one
    // at the edge of the other column's text.
    let row: Element = cell;
    while (row.parentElement && row.parentElement !== grid) row = row.parentElement;
    if (row === cell) continue;
    for (const other of row.querySelectorAll(`[${COPY_SIDE_ATTR}]`)) {
      if (other.getAttribute(COPY_SIDE_ATTR) === side) continue;
      if ((other.contains(range.startContainer) || other.contains(range.endContainer)) && clipped(range, other).toString() !== '') {
        if (isRendered) {
          const whole = cell.ownerDocument.createRange();
          whole.selectNodeContents(cell);
          pushRendered(whole, cell);
        } else {
          lines.push(cell.textContent ?? '');
        }
        break;
      }
    }
  }
  // Only images and rules selected: the text is empty but the HTML is not.
  if (lines.length === 0 && htmls.length === 0) return null;
  return { text: lines.join('\n'), html: rendered ? htmls.join('') : null };
}

/** The range's contents without what is not document text, as text and HTML. */
function renderedPiece(part: Range, doc: Document, innerText: InnerText): { text: string; html: string } {
  const holder = doc.createElement('div');
  holder.append(part.cloneContents());
  for (const el of holder.querySelectorAll(`[aria-hidden="true"], button, [${COPY_SKIP_ATTR}]`)) el.remove();
  // Off-screen but laid out (not `display: none`), so `innerText` keeps the line
  // breaks. It is read with the classes still on (they may change `display` /
  // `white-space`), and they are stripped only afterwards.
  holder.style.cssText = 'position: fixed; left: -99999px; top: 0; width: 600px;';
  doc.body.append(holder);
  let text: string;
  try {
    text = innerText(holder).replace(/\n+$/, '');
  } finally {
    holder.remove();
  }
  holder.removeAttribute('style');
  // A range that only touches the pane's edge clones empty wrappers: no text and
  // nothing to show (image, rule, ...) means nothing was selected.
  if (text === '' && !holder.querySelector(CONTENT_ELEMENTS)) return { text: '', html: '' };
  // Classes and `data-*` are this app's own hooks; leave them out of the pasted HTML (URLs stay).
  for (const el of [holder, ...holder.querySelectorAll('*')]) {
    el.removeAttribute('class');
    for (const a of [...el.attributes]) if (a.name.startsWith('data-')) el.removeAttribute(a.name);
  }
  return { text, html: holder.innerHTML };
}

/** Elements that are content without text. Not `table` / `svg`: a range touching a table's edge clones an empty one, and real ones have text. */
const CONTENT_ELEMENTS = 'img, picture, video, audio, canvas, iframe, object, embed, hr, input';

/** `node`'s contents cut to the part inside `range`. */
function clipped(range: Range, node: Element): Range {
  const part = node.ownerDocument.createRange();
  part.selectNodeContents(node);
  if (node.contains(range.startContainer)) part.setStart(range.startContainer, range.startOffset);
  if (node.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset);
  return part;
}

/** `copy` handler: replaces the clipboard text when `copyTextForSide` has an answer. */
export function handleCopy(e: ClipboardEvent, selection: Selection | null = window.getSelection()): void {
  if (e.defaultPrevented || !e.clipboardData || isTypingTarget(e.target)) return;
  if (!selection || selection.rangeCount === 0) return;
  const content = copyContentForSide(selection.getRangeAt(0));
  if (content === null) return;
  e.clipboardData.setData('text/plain', content.text);
  if (content.html !== null) e.clipboardData.setData('text/html', content.html);
  e.preventDefault();
}

/** Installs `handleCopy` and the `mousedown` recorder on the document (once, from the app root). */
export function useCopySelectedSide(): void {
  useEffect(() => {
    const onCopy = (e: ClipboardEvent) => handleCopy(e);
    const onDown = (e: MouseEvent) => recordSelectSide(e);
    document.addEventListener('copy', onCopy);
    document.addEventListener('mousedown', onDown, true);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, []);
}
