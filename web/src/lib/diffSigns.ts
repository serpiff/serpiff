// Issue #489 (docs/design.md §2 "色覚への配慮" "記号"): which `+` / `-` sign a
// raw diff line shows in its sign column — colour is never the only mark of
// an addition or a removal. The sign follows the line-number cell's colour:
// a removed side `-`, an added side `+`; a context line, a `whitespace` row
// (its `·` / `→` marks are the non-colour cue, #162) and a side with no line
// show nothing.

import type { RowKind } from '../api/types';
import type { UnifiedSide } from './hunks';

export type DiffSign = '+' | '-' | '';

/** The sign of one side of a Split row. `hasLine` is false for the empty half. */
export function splitSign(kind: RowKind, side: 'left' | 'right', hasLine: boolean): DiffSign {
  if (!hasLine) return '';
  switch (kind) {
    case 'removed':
      return side === 'left' ? '-' : '';
    case 'added':
      return side === 'right' ? '+' : '';
    case 'modified':
      return side === 'left' ? '-' : '+';
    case 'context':
    case 'whitespace':
      return '';
  }
}

/** The sign of one Unified line: a `-` line `-`, a `+` line `+`, any other blank. */
export function unifiedSign(side: UnifiedSide): DiffSign {
  if (side === 'left') return '-';
  if (side === 'right') return '+';
  return '';
}

/** How one unit of a rendered Markdown diff is drawn (§19). */
export interface RenderedUnitMark {
  /** The whole-unit tint (`.unitTintRemoved` / `.unitTintAdded`). */
  tint: boolean;
  /** Compared word by word: neutral ground, a 3px line (`.unitPairedLine*`). */
  paired: boolean;
  /** `-` for a base unit, `+` for a head unit, drawn exactly when the unit is
   * tinted or paired; `''` for any other unit. */
  sign: DiffSign;
}

/**
 * The one decision `RenderedDiff.tsx`'s `measure` makes for a unit: its tint
 * class, its paired class and its sign all come from this result, so they
 * can't disagree. `changed` is `changedUnits`' verdict, `paired` that the
 * unit is compared word by word, `plainHead` a merged list's item whose
 * number alone changed (drawn untinted, d6) or a merged table's header row
 * that isn't the same row on both sides (#252).
 */
export function renderedUnitMark(
  side: 'left' | 'right',
  unit: { changed: boolean; paired: boolean; plainHead: boolean },
): RenderedUnitMark {
  const tint = !unit.paired && unit.changed && (side === 'left' || !unit.plainHead);
  return { tint, paired: unit.paired, sign: tint || unit.paired ? (side === 'left' ? '-' : '+') : '' };
}
