import styles from './Icons.module.css';

interface Props {
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A small stroked checkmark (no fill), for "this file has been marked
 * Viewed" — replaces the earlier `&#10003;` (✓) text glyph. `FileTree`'s
 * `.markSlot` correctly flex-centers the *line box* around a text glyph,
 * but a glyph's own ink isn't necessarily centered within that line box
 * (font metrics vary, and ✓ in particular renders visibly high in most
 * fonts) — an SVG drawn directly in its own `viewBox` has no such
 * font-metric dependency, so it can be centered exactly. Used by
 * `FileTree`.
 */
export function CheckIcon({ size = 12, className }: Props) {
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
        d="M3.5 8.5 L6.5 11.5 L12.5 5"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
