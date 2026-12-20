import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A circular-arrow "refresh" glyph (an open arc with an arrowhead at its
 * end) — used by the header bar's Refresh button, which used to be a
 * text-labeled button and is now a square icon button like its
 * neighbours (the layout toggle, the eye). The
 * button's `title` carries the words; while a refresh is in flight the
 * button spins this via CSS (see DiffView.module.css `.refreshSpinning`).
 */
export function RefreshIcon({ size = 14, className }: Props) {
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
        d="M13 8a5 5 0 1 1-1.5-3.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path d="M13 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
