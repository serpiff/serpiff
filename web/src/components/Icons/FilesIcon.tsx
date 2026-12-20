import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Plays the "lines written in, then the corner folds" entrance once
   * (docs/design.md §14: 開いた瞬間に線が描かれる) — `false` (the
   * default) renders fully drawn/folded at rest, pixel-identical to a
   * plain static cut of this icon. Only `SidebarPanels` ever passes
   * `true`, and only for a panel that was just OPENED (docs/design.md
   * §13: collapsed → open, never on mount, never on collapsing), paired
   * with a `key` there so the animation restarts from 0% on every open,
   * including re-opening after collapsing it in between. */
  play?: boolean;
}

/**
 * A document with a folded corner and two lines of text — the sidebar's
 * Files panel header (docs/design.md §14, "Files は書類（FilesIcon）").
 *
 * The chosen entrance variant, which replaced an earlier lines-only cut
 * (docs/design.md §14, "開いた瞬間に線が描かれる"): on `play`, the sheet
 * starts as a plain rounded rectangle (no folded corner), its two inner
 * lines are written in one after the other, THEN the top-right corner
 * folds down.
 *
 * `.bOutline`/`.bFold` carry the folded (rest) shape as a plain `d`
 * attribute AND again as `Icons.module.css`'s own `d` property: the CSS
 * one is what `@keyframes` interpolate, and it overrides the attribute
 * wherever the browser understands `d` as a property at all; where it
 * doesn't (Safari, as of 2026), the attribute is what gets drawn, so the
 * sheet is never invisible — just always folded, which the `@supports`
 * guard in the CSS already accepts as the fallback.
 */
export function FilesIcon({ size = 14, className, play = false }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${play ? styles.play : styles.rest} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        className={styles.bOutline}
        d="M5 2.5h4.5L12.5 5.5V12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className={styles.bFold}
        d="M9.5 2.5v3h3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className={`${styles.fLine} ${styles.bLine1}`}
        d="M6.5 7h3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className={`${styles.fLine} ${styles.bLine2}`}
        d="M6.5 9.5h3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
