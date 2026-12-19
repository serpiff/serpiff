import styles from './Chevron.module.css';

interface Props {
  /** `true` for the "expanded" orientation (rotated 90° clockwise, pointing
   * down); `false` for "collapsed" (pointing right, the glyph's own
   * drawn orientation). */
  open: boolean;
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A solid, right-pointing triangle drawn as an inline SVG, rotated via a
 * `transform` on the SVG element itself (not a wrapping text glyph) —
 * unlike the `&#9656;` (▶) text glyph this replaces, the triangle here is
 * actually centered within its own square `viewBox`, so rotating it stays
 * visually centered instead of wobbling off to one side. Used by
 * `FileHeader` (expand/collapse a file's diff) and `FileTree` (expand/
 * collapse a directory).
 */
export function Chevron({ open, size = 16, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.chevron} ${open ? styles.open : ''} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 3 L12 8 L5 13 Z" fill="currentColor" />
    </svg>
  );
}
