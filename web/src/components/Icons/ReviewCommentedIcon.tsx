import styles from './Icons.module.css';

interface Props {
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A speech bubble inside a ring — the session review-state badge's
 * Commented icon (Issue #80, `lib/reviewBadge.ts`), matching
 * `ReviewApprovedIcon`/`ReviewChangesRequestedIcon`'s ring so the three
 * read as one set.
 *
 * Its own glyph rather than the header's `CommentsIcon`: that one is the
 * comments *toggle* sitting a few pixels away in the same header, and two
 * bare speech bubbles side by side read as one control (2026-09-22, from
 * the real app). The bubble here is drawn plain — no text lines inside —
 * since at 14px, inside a ring, they close up into a smudge.
 */
export function ReviewCommentedIcon({ size = 14, className }: Props) {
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
      {/* A bubble with its tail at the bottom left, scaled to sit inside
          the ring with a little air on every side. */}
      <path
        d="M5.1 5.4h5.8a.9.9 0 0 1 .9.9v2.6a.9.9 0 0 1-.9.9H7.6l-1.9 1.4V9.8h-.6a.9.9 0 0 1-.9-.9V6.3a.9.9 0 0 1 .9-.9z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
