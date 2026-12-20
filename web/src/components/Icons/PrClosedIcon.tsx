import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A cross inside a ring — a closed (not merged) pull request: the header
 * bar's Closed button and the session list's closed mark (Issue #433,
 * docs/design.md §16 「マージと close」). Drawn like `ReviewApprovedIcon`.
 */
export function PrClosedIcon({ size = 14, className }: Props) {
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
        d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
