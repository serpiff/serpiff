import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A magnifier — the search field of `SearchBar`. 16-unit viewBox, `currentColor`
 * stroke, `1.4` width — this module's usual house style (see `RefreshIcon`).
 */
export function SearchIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="6.8" cy="6.8" r="4.3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M10.1 10.1L14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
