// Where a textarea's caret is on screen (the well-known "textarea-caret" approach, no dependency): a hidden
// mirror <div> gets the textarea's text metrics and the text before the position, then a marker <span> at the
// end tells where that text ends. Used to put the emoji candidates under the caret (Issue #785).

const MIRRORED = [
  'direction',
  'overflowX',
  'overflowY',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderStyle',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'fontSize',
  'fontSizeAdjust',
  'lineHeight',
  'fontFamily',
  'textAlign',
  'textTransform',
  'textIndent',
  'textDecoration',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
] as const;

export interface CaretCoordinates {
  /** Relative to the textarea's border box (its scroll already taken off). */
  top: number;
  left: number;
  /** The line's height. */
  height: number;
}

export function getCaretCoordinates(textarea: HTMLTextAreaElement, position: number): CaretCoordinates {
  const style = window.getComputedStyle(textarea);
  const mirror = document.createElement('div');
  const ms = mirror.style;
  ms.position = 'absolute';
  ms.visibility = 'hidden';
  ms.top = '0';
  ms.left = '-9999px';
  ms.whiteSpace = 'pre-wrap';
  ms.overflowWrap = 'break-word';
  for (const prop of MIRRORED) {
    const v = style[prop];
    if (v) ms[prop] = v;
  }
  // The text's wrapping width: the content box without the scrollbar (the mirror has none, however the
  // textarea's scrollbar is set), i.e. `clientWidth` less the padding. Unknown (0) outside a layout engine.
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  ms.boxSizing = 'content-box';
  if (textarea.clientWidth > 0) ms.width = `${Math.max(0, textarea.clientWidth - padX)}px`;
  ms.overflow = 'hidden';
  mirror.textContent = textarea.value.slice(0, position);
  const marker = document.createElement('span');
  // A character so the span has a box even at the end of a line; it carries the rest of the text's wrapping.
  marker.textContent = textarea.value.slice(position) || '.';
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  const lineHeight = parseFloat(style.lineHeight);
  const borderTop = parseFloat(style.borderTopWidth) || 0;
  const borderLeft = parseFloat(style.borderLeftWidth) || 0;
  const height = Number.isFinite(lineHeight) ? lineHeight : (parseFloat(style.fontSize) || 0) * 1.2;
  const coords = {
    top: marker.offsetTop + borderTop - textarea.scrollTop,
    left: marker.offsetLeft + borderLeft - textarea.scrollLeft,
    height,
  };
  document.body.removeChild(mirror);
  return coords;
}
