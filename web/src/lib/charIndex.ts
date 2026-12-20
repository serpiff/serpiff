// Conversions between the API's `character` (a Unicode scalar index, docs/design.md §8 「座標」) and
// a JS string's UTF-16 index (the DOM, search marks, pending marks). They agree on BMP-only text;
// an astral character (an emoji) is one scalar and two UTF-16 units.

/** The UTF-16 offset into `text` of the API's `char` index `charIndex` (a Unicode scalar count).
 * Clamped to `[0, text.length]`. */
export function charToUtf16(text: string, charIndex: number): number {
  if (charIndex <= 0) return 0;
  let units = 0;
  let n = 0;
  for (const ch of text) {
    if (n === charIndex) return units;
    units += ch.length;
    n++;
  }
  return units;
}

/** The API's `char` index (Unicode scalars) of the UTF-16 offset `utf16Index` into `text`. An offset
 * in the middle of a surrogate pair truncates to that scalar (as `char_index_from_position` in
 * crates/lsp/src/position.rs does). Clamped to `[0, scalar count]`. */
export function utf16ToChar(text: string, utf16Index: number): number {
  if (utf16Index <= 0) return 0;
  let units = 0;
  let n = 0;
  for (const ch of text) {
    if (utf16Index < units + ch.length) return n;
    units += ch.length;
    n++;
  }
  return n;
}
