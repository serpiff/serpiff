import styles from './Icons.module.css';

interface Props {
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A small exclamation mark drawn as a rounded bar plus a dot (not text),
 * for "this file changed again after being marked Viewed" — replaces the
 * earlier bare `!` text glyph, for the same reason `CheckIcon` replaces
 * `&#10003;` (✓): drawn directly in its own `viewBox`, not dependent on a
 * particular font's vertical metrics for this glyph, so it stays correctly
 * centered in `FileTree`'s flex-centered `.markSlot` regardless of font.
 * Used by `FileTree`.
 */
export function ExclamationIcon({ size = 12, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <line x1="8" y1="3" x2="8" y2="9.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <circle cx="8" cy="12.5" r="1.1" fill="currentColor" />
    </svg>
  );
}
