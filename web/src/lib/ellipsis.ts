// The trailing "…" of a button or menu item that opens a place to enter or confirm something before it
// runs (docs/design.md §46 「末尾の「…」」).

/** `text` with a trailing "…" (a label the dictionary holds without it because other places use it as is). */
export function withEllipsis(text: string): string {
  return text.endsWith('…') ? text : `${text}…`;
}
