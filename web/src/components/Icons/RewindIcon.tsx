import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A U-turn arrow, stroked like the other 16px icons (1.4, round): it starts at the top left, goes
 * down and around, and ends pointing up at the top right. The "Rewind to here" button at the top
 * right of one's own chat message (not a circular arrow, which reads as "refresh"; docs/design.md
 * §61).
 */
export function RewindIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M2.6 3.2v5.7a4 4 0 0 0 8 0V3.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M7.8 6l2.8-2.8L13.4 6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
