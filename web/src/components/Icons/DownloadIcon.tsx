import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A down arrow into a tray — "install" (the missing-language-server row's
 * button in the footer's "⚠ N" list, which opens the install popover).
 * Same 16-unit viewBox and 1.4 stroke as the header's other line icons.
 */
export function DownloadIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 2.5v7.5M4.8 6.8L8 10l3.2-3.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M3 11.5V13a.5.5 0 0 0 .5.5h9a.5.5 0 0 0 .5-.5v-1.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
