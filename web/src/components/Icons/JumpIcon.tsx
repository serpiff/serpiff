import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A plain "↗" — a diagonal plus its own arrowhead, nothing else — for
 * `PeekPanel`'s "Go to declaration" button (docs/design.md §14: the text
 * "Go" reads as the Go *language*'s own label on a button that's
 * specifically about jumping somewhere, not about Go the language). Same
 * viewBox/stroke convention as `PinIcon`/`HistoryBackIcon` — the plain
 * diagonal-arrow variant (chosen over a circle/crosshair "target" glyph:
 * fewer lines, reads clearly even at 12px, and matches GitHub's own "jump
 * to file" arrow).
 */
export function JumpIcon({ size = 14, className }: Props) {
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
        d="M4 12 12 4M6.2 4H12v5.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
