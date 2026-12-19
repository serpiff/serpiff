import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A puzzle piece, stroked: a square with a knob on the top and one on the right, and a notch on the
 * left (without it the shape does not read as a puzzle piece). The left rail's
 * Chrome extension button, which opens its Chrome Web Store page (docs/design.md §13 「レールと 1 区画ずつの表示」, §37 「配布」). Not the
 * Chrome logo, on purpose (Google's trademark rules).
 */
export function PuzzleIcon({ size = 16, className }: Props) {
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
        d="M2.75 5.5h3a1.5 1.5 0 1 1 3 0h3v2a1.5 1.5 0 1 1 0 3v3h-9v-3a1.5 1.5 0 1 0 0-3z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
