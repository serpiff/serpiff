import { useId, useState } from 'react';

import type { DiffLayout } from '../../store';
import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** The layout the diff is CURRENTLY shown in — docs/design.md §14: a
   * toggle's icon draws the current state, not the one a press switches
   * to. */
  layout: DiffLayout;
  /** The saved layout is Split but it is shown as Unified for want of width (docs/design.md §13「幅が足りない Split は
   * 一時的に Unified にする」, §14): a third shape, a narrowed frame with inward arrows. Only with
   * `layout="unified"`. */
  auto?: boolean;
}

/**
 * Issue #229 (docs/design.md §14): the header bar's Split/Unified toggle.
 * A rounded frame (1.4 stroke); inside it, `split`
 * fills the LEFT HALF, and `unified` cuts the span from the top stroke's
 * outer edge to the bottom stroke's inner edge into four horizontal bands
 * and fills the 1st and 3rd (filled, empty, filled, empty).
 *
 * The fills are clipped at the frame stroke's centre, so they can slide in
 * and out of it. They run under the stroke rather than stopping at its
 * inner edge: fills that only touch the stroke leave a faint gap line
 * when the icon is downscaled (Issue #798, docs/design.md §14).
 *
 * On a switch (from any source — this button, its "…" menu row, `u` —
 * since it follows `layout` itself, like the eye/comments icons), one
 * keyframe run plays (`.layoutToUnified` / `.layoutToSplit`):
 *  - to Unified: the half slides out to the left, then the two bands slide
 *    in from the right, one after the other;
 *  - to Split: the two bands slide out to the left, one after the other,
 *    then the half is wiped in from the middle towards the left.
 * Never on mount (`played` starts at 0): an icon first drawn in a layout
 * just shows it. `key={played}` restarts the run on every switch, even
 * mid-run. Under `prefers-reduced-motion: reduce` the run is dropped and
 * the rest state (`.layoutSplit` / `.layoutUnified`) shows at once.
 */
export function DiffLayoutIcon({ size = 14, className, layout, auto = false }: Props) {
  const clipId = useId();
  const [shown, setShown] = useState(layout);
  const [shownAuto, setShownAuto] = useState(auto);
  const [played, setPlayed] = useState(0);
  if (layout !== shown || auto !== shownAuto) {
    setShown(layout);
    setShownAuto(auto);
    // Swapping into or out of the temporary shape plays nothing: the window's width changing is
    // the cue. Only a switch between plain Split and plain Unified runs.
    if (layout !== shown && !auto && !shownAuto) setPlayed((n) => n + 1);
  }
  if (auto && layout === 'unified') {
    return (
      <svg
        key={played}
        viewBox="0 0 16 16"
        width={size}
        height={size}
        className={`${styles.icon} ${className ?? ''}`}
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          {/* The narrowed frame (x 4–12), same clip rule as the plain shape (Issue #798). */}
          <clipPath id={clipId}>
            <rect x="4" y="2.5" width="8" height="11" rx="1.5" />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clipId})`} fill="currentColor">
          <rect x="4" y="2.5" width="8" height="2.05" />
          <rect x="4" y="7.3" width="8" height="2.75" />
        </g>
        <rect x="4" y="2.5" width="8" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path
          d="M.9 6.2 2.6 8 .9 9.8M15.1 6.2 13.4 8l1.7 1.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  const rest = layout === 'split' ? styles.layoutSplit : styles.layoutUnified;
  const run = played === 0 ? '' : layout === 'split' ? styles.layoutToSplit : styles.layoutToUnified;
  return (
    <svg
      key={played}
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${rest} ${run} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        {/* The frame's own shape: the stroke is centred on x 1.5–14.5 /
            y 2.5–13.5, and clipping there (not at the stroke's inner edge,
            0.7 in) lets the fills sit under the stroke, so no gap line
            shows when downscaled (Issue #798). */}
        <clipPath id={clipId}>
          <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${clipId})`} fill="currentColor">
        <rect className={styles.layoutHalf} x="1.5" y="2.5" width="6.5" height="11" />
        {/* Four bands of 2.75 over y 1.8 (the top stroke's outer edge) to 12.8
            (the bottom stroke's inner edge), corners ignored: the 1st and
            3rd. The 1st sits under the top stroke, so with it it reads as
            2.75. Splitting only the inside (9.6) into fours would join the
            1st to the stroke and make it look thicker than the 3rd. */}
        <rect className={`${styles.layoutBand} ${styles.layoutBand1}`} x="1.5" y="2.5" width="13" height="2.05" />
        <rect className={`${styles.layoutBand} ${styles.layoutBand3}`} x="1.5" y="7.3" width="13" height="2.75" />
      </g>
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}
