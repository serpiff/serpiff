import styles from './Icons.module.css';

interface Props {
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A commit node: a circle with a line running through it, like a git graph's
 * row. For the header's Commits toggle (docs/design.md §28).
 */
export function CommitIcon({ size = 13, className }: Props) {
  return (
    <svg
      viewBox="0 0 14 14"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="7" cy="7" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M1 7h3.6M9.4 7H13"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
