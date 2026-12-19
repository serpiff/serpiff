import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A speech bubble with a check — the header bar's Review button
 * (`DiffView.tsx`, `title="Review (r)"`), which opens `ReviewDialog`
 * (docs/design.md §16 "レビュー送信"). Same 16-unit viewBox and stroke 1.4
 * as every other header-bar icon; copied from the approved mock's
 * `#reviewB` icon.
 */
export function ReviewIcon({ size = 14, className }: Props) {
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
        d="M2.5 2.5h11a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H7l-3.2 2.4V12H2.5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M5.5 7.2l1.7 1.6 3.3-3.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
