import type { ChecksHeaderState } from '../../lib/checks';
import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Plays the entrance once (docs/design.md §13/§14): the circle draws in, then the check (the
   * pending arc draws in while spinning). `failing` has no circle (Issue #1208): its two strokes
   * of the X draw in one after the other. Only `SidebarPanels` passes `true`: for a panel that was
   * just opened, and when a running check finishes (pending -> failing / success), with a changing
   * `key`, and only while the icon still shows the state it was started for. `false` (the default)
   * renders fully drawn at rest. */
  play?: boolean;
  /** The CI result the icon shows (Issue #787, docs/design.md §29 "区画"); `neutral` by default. */
  state?: ChecksHeaderState;
}

const STATE_CLASS: Record<ChecksHeaderState, string> = {
  failing: styles.chkFailing,
  pending: styles.chkPending,
  success: styles.chkSuccess,
  neutral: '',
};

const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: '1.4',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

/**
 * The sidebar's Checks panel header icon (Issue #427 / #787, docs/design.md §29 "区画"):
 * a circle with a check (`success`, `neutral`), a spinning 3/4 arc (`pending`), or a bare X
 * without a circle (`failing`, filling the circle's box; Issue #1208: a circled cross would look
 * like `PrClosedIcon`). Drawn in `currentColor`; the state's class sets `color` (`--danger` / `--warn` /
 * `--ok`), and `neutral` keeps the header's own colour.
 */
export function ChecksIcon({ size = 14, className, play = false, state = 'neutral' }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${play ? styles.play : styles.rest} ${styles.delayed} ${STATE_CLASS[state]} ${className ?? ''}`}
      data-state={state}
      aria-hidden="true"
      focusable="false"
    >
      {state === 'pending' ? (
        <g className={styles.chkSpin}>
          <path className={styles.chkCircle} pathLength={1} d="M8 1.8a6.2 6.2 0 1 1 -6.2 6.2" {...STROKE} />
        </g>
      ) : state === 'failing' ? (
        <>
          <path className={styles.chkMark} pathLength={1} d="M4.5 4.5 11.5 11.5" {...STROKE} />
          <path className={styles.chkMark2} pathLength={1} d="M11.5 4.5 4.5 11.5" {...STROKE} />
        </>
      ) : (
        <>
          <path
            className={styles.chkCircle}
            pathLength={1}
            d="M8 1.8a6.2 6.2 0 1 1 0 12.4 6.2 6.2 0 0 1 0-12.4z"
            {...STROKE}
          />
          <path className={styles.chkMark} pathLength={1} d="M5.2 8.3 7.2 10.3 10.9 6" {...STROKE} />
        </>
      )}
    </svg>
  );
}
