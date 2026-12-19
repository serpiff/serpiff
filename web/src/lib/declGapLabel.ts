// Issue #1031 (docs/design.md §2 "gap の行の宣言の名前"): the name of the
// declaration a hunk gap is folded inside, shown at the gap row's left edge
// like a YAML key path (`yamlOutline.ts`). Pure, like `yamlRowPaths`.

import type { DeclEntry } from '../api/types';
import { declLabel } from './decls';
import { isMarkdownPath } from './paths';

/**
 * Builds the lookup behind a gap's declaration name. The row -> (unit,
 * segment) table and the head line -> row table are built once; each gap is
 * then answered in O(1). The returned function takes a gap's `[start, end)`
 * row range and returns `declLabel(entry, path)`, or `undefined` when none
 * applies:
 *  - the gap's last row (`end - 1`) and the row after it (`end`) are not in
 *    the same segment of the same unit (the gap ends between units, or `end`
 *    is past the last row). The gap may start before the unit (it can run on
 *    from the top of the file or from the previous unit, which is where the
 *    name row gets folded);
 *  - the unit's name row (`name_span.line`, a 1-based head line) is below
 *    the gap (the name is still to be seen), or cannot be found among
 *    `rows`. A name row right above the gap still labels: a new function
 *    may start inside the folded lines, so the name is always spelled out.
 *
 * A header unit never labels. A unit with no `name_span` (`deleted`, an empty
 * grouped declaration) counts as long as the gap ends inside it.
 * `decls === null` and Markdown never label (Markdown headings already label
 * the gap; YAML has no units).
 */
export function declGapLabels(
  rows: readonly { right: { number: number } | null }[],
  decls: DeclEntry[] | null,
  path: string,
): (gap: { start: number; end: number }) => string | undefined {
  if (decls === null || decls.length === 0 || isMarkdownPath(path)) return () => undefined;

  // Row index -> index into `decls` (-1: none) and the segment index it falls
  // in. The first unit to claim a row wins, as `unitAtRow` does.
  const unitOf = new Int32Array(rows.length).fill(-1);
  const segOf = new Int32Array(rows.length);
  decls.forEach((entry, u) => {
    entry.segments.forEach((seg, s) => {
      const end = Math.min(seg.end, rows.length);
      for (let i = Math.max(seg.start, 0); i < end; i++) {
        if (unitOf[i] === -1) {
          unitOf[i] = u;
          segOf[i] = s;
        }
      }
    });
  });
  // Head line number -> row index, only for the lines some unit names.
  const nameLines = new Set<number>();
  for (const entry of decls) if (entry.name_span !== null) nameLines.add(entry.name_span.line);
  const rowOfNameLine = new Map<number, number>();
  rows.forEach((r, i) => {
    if (r.right && nameLines.has(r.right.number)) rowOfNameLine.set(r.right.number, i);
  });

  return (gap) => {
    const last = gap.end - 1;
    if (last < 0 || gap.end >= rows.length) return undefined;
    const u = unitOf[last];
    if (u === -1 || unitOf[gap.end] !== u || segOf[last] !== segOf[gap.end]) return undefined;
    const entry = decls[u];
    // A header is not a declaration: "inside which declaration" does not fit.
    if (entry.kind === 'header') return undefined;
    if (entry.name_span !== null) {
      const n = rowOfNameLine.get(entry.name_span.line);
      if (n === undefined || n > gap.end - 1) return undefined;
    }
    return declLabel(entry, path);
  };
}
