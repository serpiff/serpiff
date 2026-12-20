import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Whether some declarations are folded right now (the toggle's "Expand"
   * state): two right-pointing chevrons, one above the other (▸▸). `false`
   * draws two down-pointing chevrons, also one above the other (▾▾) — the
   * glyph shows the state the view is IN
   * (docs/design.md §14), and the button's `title`
   * names what a press does. */
  folded: boolean;
}

/**
 * A small stroked glyph for `FileHeader`'s "expand / collapse every changed
 * declaration" toggle (Issue #137, docs/design.md §7): a pair of chevrons in
 * the same orientation as the per-file/per-declaration ▸ / ▾, stacked
 * vertically in both states.
 */
export function FoldAllIcon({ size = 14, className, folded }: Props) {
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
        d={folded ? 'M6 1.5 L9.5 4.25 L6 7 M6 9 L9.5 11.75 L6 14.5' : 'M4.5 3 L8 6.5 L11.5 3 M4.5 9.5 L8 13 L11.5 9.5'}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
