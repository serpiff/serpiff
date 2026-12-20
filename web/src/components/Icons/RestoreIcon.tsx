import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A "return" arrow (↩) — the review-request dialog's Restore button on a
 * Dismissed row (Issue #532, docs/design.md §34 「ダイアログ」).
 */
export function RestoreIcon({ size = 13, className }: Props) {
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
        d="M5.5 3.5 2.5 6.5l3 3M2.8 6.5H10a3.5 3.5 0 0 1 0 7H7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
