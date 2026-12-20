import styles from './Icons.module.css';

interface Props {
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A stroked checkmark inside a ring — the session review-state badge's
 * Approved icon (Issue #80, `lib/reviewBadge.ts`), shown on the session
 * header and in the session list. The ring (rather than a bare check, like
 * `CheckIcon`'s Viewed mark) reads as a status badge instead of a
 * checkbox-style mark, so it doesn't collide visually with `CheckIcon`/
 * `AllViewedIcon` elsewhere in the same views. Colour comes from
 * `currentColor` — callers set `color: var(--ok)`.
 */
export function ReviewApprovedIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M5 8.2 L7.1 10.3 L11.2 5.9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
