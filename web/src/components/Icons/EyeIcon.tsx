import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Whether the toggle this icon lives on is currently ON — the eye
   * closes (viewed items are hidden right now); `false` leaves it open.
   * One glyph in two states: an eye has a closed state of its own. */
  closed?: boolean;
}

/**
 * A small stroked "eye" glyph for the header bar's hide-viewed toggle
 * (`DiffView`'s `.headerBar`, next to the Refresh button). Open
 * while everything is shown; when viewed files/declarations are hidden it
 * BLINKS SHUT — the almond and its pupil squash down onto the almond's
 * own lower arc, which is already there waiting (2026-09-20, at the
 * user's request; earlier versions drew a static diagonal slash, then
 * closed onto a straight line). The motion lives
 * in CSS (Icons.module.css) so it also honours `prefers-reduced-motion`,
 * same as this file's other animated glyphs.
 */
export function EyeIcon({ size = 14, className, closed = false }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      {/* The closed lid: the almond's own LOWER arc, kept where it
          already is, so shutting the eye simply drops the upper half onto
          a curve that was always there rather than onto a straight line
          that never belonged to the shape. */}
      <path
        d="M1.2 8S3.8 12.8 8 12.8 14.8 8 14.8 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        className={closed ? `${styles.eyeLid} ${styles.eyeLidShut}` : styles.eyeLid}
      />
      <g className={closed ? `${styles.eyeBall} ${styles.eyeBallShut}` : styles.eyeBall}>
        <path
          d="M1.2 8S3.8 3.2 8 3.2 14.8 8 14.8 8 12.2 12.8 8 12.8 1.2 8 1.2 8Z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <circle cx="8" cy="8" r="1.8" fill="none" stroke="currentColor" strokeWidth="1.4" />
      </g>
    </svg>
  );
}
