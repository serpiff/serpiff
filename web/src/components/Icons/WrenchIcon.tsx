import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A stroked wrench — the `Setup…` row of the header bar's "…" menu (`HeaderBar.tsx`, docs/design.md §7).
 * Same 16 box and 1.4 stroke as the other header icons.
 */
export function WrenchIcon({ size = 14, className }: Props) {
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
        d="M10.2 2.2a3.3 3.3 0 0 0-3 4.4L2.5 11.3a1.5 1.5 0 0 0 2.2 2.2l4.7-4.7a3.3 3.3 0 0 0 4.4-3l-1.9 1.9-1.8-.4-.4-1.8 1.9-1.9a3.3 3.3 0 0 0-1.4-1.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
