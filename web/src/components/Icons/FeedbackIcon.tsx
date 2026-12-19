import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A stroked speech bubble with an exclamation mark inside: the left rail's "send feedback" button (docs/design.md §13).
 * The same bubble family as `CommentsIcon` (§16), but the mark inside is a `!` (a stroke and a dot), not two lines, so the
 * two read apart at the rail's 16px.
 */
export function FeedbackIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M3.5 2.5h9a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H8L5 14v-2.5H3.5A1.5 1.5 0 0 1 2 10V4a1.5 1.5 0 0 1 1.5-1.5z" />
        <path d="M8 4.8v2.6" />
        <path d="M8 9.2v.1" />
      </g>
    </svg>
  );
}
