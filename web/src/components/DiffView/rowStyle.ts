// `rowClassName` used to live inline in SplitDiff.tsx, but M3 stage 3's
// `PeekPanel.tsx` needs the exact same added/removed/modified/context
// coloring for its own body rows — and a plain function (not a component)
// exported from a `.tsx` component file breaks React Fast Refresh's
// ability to hot-reload that file correctly (oxlint's own
// `react/only-export-components` rule), so it moved out to this small
// `.ts` module instead of being exported straight from SplitDiff.tsx.

import type { RowKind } from '../../api/types';
import type { UnifiedSide } from '../../lib/hunks';
import { unifiedGutterTone, unifiedLineTone } from '../../lib/unified';
import styles from './SplitDiff.module.css';

/** The row-kind background class for a diff row's cells — shared by
 * `SplitDiff.tsx`'s own `Row` and `PeekPanel.tsx`'s `PeekLine`. */
export function rowClassName(kind: RowKind, inline = false): string {
  switch (kind) {
    case 'context':
      return styles.rowContext;
    case 'added':
      return styles.rowAdded;
    case 'removed':
      return styles.rowRemoved;
    case 'modified':
      // Issue #228 (docs/design.md §2 "行内差分"): a pair with an inline
      // diff has a neutral body; only the changed ranges are tinted.
      return inline ? styles.rowModifiedInline : styles.rowModified;
    case 'whitespace':
      return styles.rowWhitespace;
  }
}

/** Issue #229 (docs/design.md §2 "Unified 表示" "行の見た目"): the colour
 * class for ONE Unified line — `lib/unified.ts`'s `unifiedLineTone` (a `-`
 * line removed-red, a `+` line added-green, a context/whitespace line its
 * row's own class, which colours every cell alike) as a class. */
export function unifiedRowClassName(kind: RowKind, side: UnifiedSide, inline = false): string {
  // `.rowRemoved`/`.rowAdded` colour only one half of a Split row, so the
  // two changed tones get their own whole-line classes.
  const tone = unifiedLineTone(kind, side);
  // Issue #228: a `modified` pair with an inline diff — neutral body, the
  // number cell keeps the `-`/`+` colour.
  if (inline && kind === 'modified') {
    if (tone === 'removed') return styles.unifiedInlineRemoved;
    if (tone === 'added') return styles.unifiedInlineAdded;
  }
  if (tone === 'removed') return styles.unifiedRemoved;
  if (tone === 'added') return styles.unifiedAdded;
  return rowClassName(tone);
}

/** The declaration gutter's background class for one Unified line —
 * `lib/unified.ts`'s `unifiedGutterTone`. */
export function unifiedGutterBgClass(kind: RowKind, side: UnifiedSide): string {
  switch (unifiedGutterTone(kind, side)) {
    case 'removed':
      return styles.gutterRemovedBg;
    case 'added':
      return styles.gutterAddedBg;
    case null:
      return '';
  }
}
