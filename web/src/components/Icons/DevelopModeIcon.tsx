import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * The mode toggle's Develop glyph, and the session list's mark for a Develop worktree
 * (docs/design.md §59): a D in the diff's colours, the vertical stroke red
 * (`--diff-inline-removed-line`) and the arc green (`--diff-inline-added-line`), so it follows the
 * colour-blind palettes (§2). The arc is a half circle squeezed sideways (4.25 × 4.85): beside a
 * 2.2 stroke and a 1.0 gap a true half circle would not have the width. Same box as
 * `ReviewModeIcon` (left 3.175, right 12.825, top 2.05, bottom 13.95).
 */
export function DevelopModeIcon({ size = 16, className }: Props) {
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
      <path d="M7.475 3.15A4.25 4.85 0 0 1 7.475 12.85" style={{ stroke: 'var(--diff-inline-added-line)' }} />
    </svg>
  );
}
