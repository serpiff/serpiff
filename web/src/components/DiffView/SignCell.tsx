import type { DiffSign } from '../../lib/diffSigns';
import styles from './SplitDiff.module.css';

/**
 * Issue #489 (docs/design.md §2 "色覚への配慮" "記号"): the `+` / `-` sign
 * cell between a line-number cell and its text cell — a grid cell of its own
 * (`lib/diffColumns.ts`'s `SIGN_TRACK`), so the sign never enters the text's
 * selection or copy, and a wrapped line's text keeps its left edge. Only
 * rendered while the `showDiffSigns` setting is on (the track goes with it).
 * `side` picks the background rule that follows the number cell's colour
 * (`.signLeft` / `.signRight`, Split) or the line's own (`.signUnified`).
 */
export function SignCell({ sign, side }: { sign: DiffSign; side: 'left' | 'right' | 'unified' }) {
  const tone = sign === '-' ? styles.signRemoved : sign === '+' ? styles.signAdded : '';
  const sideClass = side === 'left' ? styles.signLeft : side === 'right' ? styles.signRight : styles.signUnified;
  return (
    <div className={`${styles.sign} ${sideClass}${tone ? ` ${tone}` : ''}`} aria-hidden>
      {sign}
    </div>
  );
}
