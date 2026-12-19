import type { PointerEvent as ReactPointerEvent } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';

import type { DiffSide } from '../../api/types';
import type { DragLine } from '../../lib/rangeDrag';
import { blurTypingFocus } from '../../lib/typingTarget';
import styles from './SplitDiff.module.css';

/** A line-number cell's pointer wiring (#374, docs/design.md §16 "行番号の
 * 選択"): the press starts `SplitDiff`'s selection, and the mousedown's
 * default (a text selection, and a caret that would later block the row's
 * own click) is dropped. Nothing for a cell with no line / a row with no
 * index (`rowIndex === null`), or with no selection wired. A "+" inside the
 * cell has its own handlers. `standsForBase`: the cell is the ONE number of a Unified `both` line (a context / whitespace line
 * drawn with the single column, docs/design.md §92), so it may stand for the row's base line too (§107, Issue #1589); never set for
 * a since-viewed line, whose base side is `viewed_text`. */
export function lineNumberProps(
  onNumPointerDown: ((e: ReactPointerEvent<HTMLElement>, side: DiffSide, rowIndex: number, standsForBase?: boolean) => void) | undefined,
  side: DiffSide,
  rowIndex: number | null,
  hasLine: boolean,
  standsForBase = false,
) {
  if (!onNumPointerDown || rowIndex === null || !hasLine) return {};
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => onNumPointerDown(e, side, rowIndex, standsForBase),
    onMouseDown: (e: ReactMouseEvent) => {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || (e.target as HTMLElement).closest('button')) return;
      e.preventDefault();
      window.getSelection()?.removeAllRanges();
      // The default would also have moved the focus off the comment editor;
      // left there, Esc / j / k would go to its textarea.
      blurTypingFocus();
    },
  };
}

/** The classes of the dragged side's number cell for its slice of the range
 * line (`SplitDiff.module.css`'s `.dragLine*`); `''` for the other column. */
export function dragLineClass(dragLine: DragLine | undefined, side: DiffSide): string {
  if (!dragLine || dragLine.side !== side) return '';
  const part = dragLine.part === 'mid' ? '' : `${dragLine.part === 'start' ? 'Start' : 'End'}${dragLine.down ? 'Down' : 'Up'}`;
  return ` ${styles.dragLine}${part ? ` ${styles[`dragLine${part}` as 'dragLine']}` : ''}`;
}

