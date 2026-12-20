import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A bell — the Develop list's "Claude finished and is waiting for you" mark
 * (Issue #1173, docs/design.md §59 「応答の終わりの印」). Same 16-unit viewBox,
 * 1.4 stroke, round caps and joins as the header's other line icons (§14); the
 * colour is `currentColor`, so the caller picks it (`--warn` in the list).
 * Drawn: the dome, its rim (a line running past the sides), the top nub, and the clapper below.
 */
export function BellIcon({ size = 12, className }: Props) {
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
        d="M2.8 11.6H13.2M4.2 11.6V7A3.8 3.8 0 0 1 11.8 7V11.6M8 1.8V3.2M6.4 14.3H9.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
