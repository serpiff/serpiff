import styles from './Icons.module.css';

interface Props {
  /** The envelope's rendered HEIGHT in px; the width follows the viewBox's
   * 11:8 aspect ratio. */
  height?: number;
  className?: string;
}

/**
 * A filled envelope with its flap cut out as a "V" — the review-request chip
 * (Issue #497, docs/design.md §34 「チップ」). Sized like `WarningIcon`: the
 * chip's text is the header's 11px/600 digits, cap-height tall (~8px), so the
 * default `height` is 8, and the viewBox (`0 0 11 8`) is exactly the
 * envelope's own outline — no padding on any side — so the chip's `gap` alone
 * sets the space to the count, and `align-items: center` centres it on the
 * digits.
 *
 * ONE even-odd path in `currentColor`: the outline, then the flap's chevron
 * as a hole, so the chip's own background shows through it.
 */
export function EnvelopeIcon({ height = 8, className }: Props) {
  return (
    <svg
      viewBox="0 0 11 8"
      width={(height * 11) / 8}
      height={height}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M0 0H11V8H0Z M1.2 1.4L5.5 4.8L9.8 1.4V2.9L5.5 6.3L1.2 2.9Z" fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
