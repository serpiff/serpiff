import styles from './Chevron.module.css';

interface Props {
  /** Both width and height, in px (the SVG's `viewBox` is square). */
  size?: number;
  className?: string;
}

/**
 * A small stroked chevron pointing down, for a dropdown/combobox-style
 * control — unlike `Chevron` (a solid, right-pointing triangle used for
 * tree/section disclosure), this is drawn as an open stroke (no fill), the
 * conventional shape for "this is a select/dropdown, click to open" rather
 * than "this is a collapsible tree node". Always points down (it marks the
 * control as a dropdown; it does not indicate state). Used by
 * `SessionList`'s session switcher.
 */
export function Caret({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.chevron} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 6 L8 10 L12 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
