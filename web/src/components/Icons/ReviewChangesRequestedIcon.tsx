import styles from './Icons.module.css';

interface Props {
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A cross inside a ring — the session review-state badge's Changes
 * requested icon (Issue #80, `lib/reviewBadge.ts`), shown on the session
 * header and in the session list. Same ring-badge family as
 * `ReviewApprovedIcon`, a cross rather than a "!" so it isn't read as the
 * unrelated "file changed since Viewed" mark `ExclamationIcon` already
 * owns in `FileTree`. Colour comes from `currentColor` — callers set
 * `color: var(--danger)`.
 */
export function ReviewChangesRequestedIcon({ size = 14, className }: Props) {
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
        d="M5.6 5.6 L10.4 10.4 M10.4 5.6 L5.6 10.4"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
