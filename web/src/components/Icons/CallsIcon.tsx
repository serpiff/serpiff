import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Plays the "trunk grows, bar spreads, stubs drop, arrowheads draw" entrance
   * once (docs/design.md §14: 開いた瞬間に線が描かれる) — `false` (the
   * default) renders fully drawn/opaque at rest. Only `SidebarPanels`
   * ever passes `true`, and only for a panel that was just OPENED
   * (docs/design.md §13: collapsed → open, never on mount, never on
   * collapsing), paired with a `key` there so the animation restarts
   * from 0% on every open, including re-opening after collapsing it in
   * between. */
  play?: boolean;
  /** Upside down (`CallersIcon`): the same shapes and animation, mirrored top to bottom. */
  flipped?: boolean;
}

/** Shifts the drawing (ink y 1.3–13.9) down 0.4 so it is centred in the 16-unit viewBox
 * (1.7–14.3): flipping about y=8 then gives the same range, so Calls and Callers line up. */
const CENTER = 'translate(0 0.4)';

/**
 * A box branching into two downward arrows — "what does this call?" — for the
 * sidebar's Calls panel header (docs/design.md §14, "Calls は箱から下へ広がる矢印").
 * `CallersIcon` is this same icon flipped top to bottom (`flipped`), so the shape and the
 * entrance order are defined once.
 *
 * Kept as separate elements (the top box, the trunk, the bar as TWO
 * half-paths both starting at the centre, two stubs, two arrowheads)
 * rather than fewer combined paths — what lets the entrance animation
 * (`.cTrunk`/`.cBar`/`.cStub`/`.cHead`, `Icons.module.css`) draw the trunk
 * down, spread the bar outward from the centre, drop the stubs, and draw
 * the two arrowheads, in that order, on `play`.
 */
export function CallsIcon({ size = 14, className, play = false, flipped = false }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${play ? styles.play : styles.rest} ${styles.delayed} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <g transform={flipped ? `matrix(1 0 0 -1 0 16) ${CENTER}` : CENTER}>
        <rect x="5.5" y="2" width="5" height="3.2" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        <path
          className={styles.cTrunk}
          pathLength={1}
          d="M8 5.2v2.6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className={styles.cBar}
          pathLength={1}
          d="M8 7.8H4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className={styles.cBar}
          pathLength={1}
          d="M8 7.8h4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className={styles.cStub}
          pathLength={1}
          d="M4 7.8v5.4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className={styles.cStub}
          pathLength={1}
          d="M12 7.8v5.4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className={styles.cHead}
          pathLength={1}
          d="M2.4 11.4L4 13.2l1.6-1.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          className={styles.cHead}
          pathLength={1}
          d="M10.4 11.4L12 13.2l1.6-1.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}
