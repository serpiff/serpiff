import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A git-merge glyph (two branch nodes joined into one) — the header bar's
 * Merge / Merged buttons and the session list's merged mark (Issue #433,
 * docs/design.md §16 「マージと close」). Same 16-unit viewBox and stroke 1.4
 * as the other header-bar icons; colour from `currentColor`.
 */
export function MergeIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="4" cy="3.6" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="4" cy="12.4" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="12" cy="9.6" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M4 5.3v5.4M4 5.3c0 3 2.2 4.3 6.3 4.3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
