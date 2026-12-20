import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * Three filled dots — the header bar's "…" overflow button (Issue #160
 * stage 1, docs/design.md §7 "ヘッダーバーの幅"): opens `HeaderOverflowMenu`
 * with whichever buttons the bar has had to move out of the row. Filled,
 * not stroked, like the gear's own body (`SettingsIcon`) — a row of three
 * small dots reads clearly at this size even without the 1.4 stroke every
 * other header icon otherwise shares (`currentColor`, so it still follows
 * the `IconButton`'s colour, tone `neutral`, the same way).
 */
export function MoreIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="3.5" cy="8" r="1.4" fill="currentColor" />
      <circle cx="8" cy="8" r="1.4" fill="currentColor" />
      <circle cx="12.5" cy="8" r="1.4" fill="currentColor" />
    </svg>
  );
}
