import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A stroked phone with signal arcs: a rounded upright frame a little left of center with a home-bar dash at its
 * bottom, and two radio arcs to its right (connect from the phone). Used by the home screen's "…" menu row
 * (`AppMenuButton`, docs/design.md §91) and the left rail's button (§13).
 */
export function PhoneIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="2" width="7.5" height="12" rx="1.8" />
        <path d="M4.9 11.6h1.7" />
        <path d="M11.6 6a3 3 0 0 1 0 4" />
        <path d="M13.6 4.4a5.3 5.3 0 0 1 0 7.2" />
      </g>
    </svg>
  );
}
