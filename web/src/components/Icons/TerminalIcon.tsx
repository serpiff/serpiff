import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A "terminal" glyph — the footer's terminal toggle (docs/design.md §27
 * "画面"): a rounded frame (the same one as `DiffLayoutIcon`'s) holding a `>`
 * prompt and a cursor underscore.
 */
export function TerminalIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M4.6 6l2.2 2-2.2 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line x1="8.6" y1="10.2" x2="11.4" y2="10.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
