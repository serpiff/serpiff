import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A stroked keyboard — the `Keyboard shortcuts` row of the header bar's "…" menu (`HeaderBar.tsx`,
 * docs/design.md §7): a rounded 13 x 9 frame holding two rows of four keys and a space bar.
 */
export function KeyboardIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.5" y="3.5" width="13" height="9" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M4.5 6h.01M6.83 6h.01M9.17 6h.01M11.5 6h.01M4.5 8h.01M6.83 8h.01M9.17 8h.01M11.5 8h.01M5.5 10h5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
