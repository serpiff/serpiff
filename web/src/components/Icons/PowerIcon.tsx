import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * The power symbol (an open ring with a bar through its gap) — "turn on"
 * (the LSP-trust row's button in the footer's "⚠ N" list, which opens the
 * trust popover). Same 16-unit viewBox and 1.4 stroke as the header's
 * other line icons.
 */
export function PowerIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5.5 4.2A5 5 0 1 0 10.5 4.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M8 2.5V8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
