import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Plays the "head draws in, then the shoulders" entrance once (docs/design.md §13/§14, the
   * same one-shot mechanism as `ConversationIcon`); `false` (the default) renders fully drawn.
   * Only `SidebarPanels` passes `true`, for a panel that was just opened, paired with a `key`. */
  play?: boolean;
}

/**
 * A person (head and shoulders) — the sidebar's Reviewers panel header (docs/design.md §43), and
 * the stand-in avatar of a Team row.
 */
export function ReviewersIcon({ size = 14, className, play = false }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${play ? styles.play : styles.rest} ${styles.delayed} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle
        className={styles.revHead}
        pathLength={1}
        cx="8"
        cy="5.2"
        r="2.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path
        className={styles.revBody}
        pathLength={1}
        d="M2.8 14c0-2.9 2.3-4.7 5.2-4.7s5.2 1.8 5.2 4.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
