import type { LineSelection } from './rangeDrag';

/** `L12–L18`, `L12`; a line of the old side has `-` before each number (`-L12–-L18`), so the side can be told. */
export function selectionRangeLabel(sel: Pick<LineSelection, 'side' | 'anchorLine' | 'endLine'>): string {
  const lo = Math.min(sel.anchorLine, sel.endLine);
  const hi = Math.max(sel.anchorLine, sel.endLine);
  const mark = sel.side === 'left' ? '-' : '';
  return lo === hi ? `${mark}L${lo}` : `${mark}L${lo}–${mark}L${hi}`;
}
