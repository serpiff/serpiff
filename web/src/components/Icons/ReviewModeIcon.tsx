import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * The mode toggle's Review glyph (docs/design.md §59 「モードのトグル」): an R drawn in the diff's
 * colours — the vertical stroke red (`--diff-inline-removed-line`), the rest green
 * (`--diff-inline-added-line`) — so it follows the colour-blind palettes (§2) with the diff. 16-unit
 * viewBox, stroke 2.2, round. The red and the green are 1.0 apart and not joined, and no edge is
 * drawn (a white edge is invisible on a white ground, and its gap is what keeps the two colours
 * apart). The bowl and the leg are one stroke: back to the green's left end under the bowl, then
 * a straight leg to the lower right, ending 0.3 below the vertical stroke's end (a round tip
 * touches the bottom at one point and would look raised). The outline's right edge and the leg's
 * tip line up with `DevelopModeIcon`'s.
 */
export function ReviewModeIcon({ size = 16, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      fill="none"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4.275 3.15V12.85" style={{ stroke: 'var(--diff-inline-removed-line)' }} />
      <path d="M7.475 3.15H9.165A2.56 2.56 0 0 1 9.165 8.27H7.475L11.725 13.15" style={{ stroke: 'var(--diff-inline-added-line)' }} />
    </svg>
  );
}
