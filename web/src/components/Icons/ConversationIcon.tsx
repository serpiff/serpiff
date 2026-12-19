import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Plays the "back bubble draws in, then the front one, then its
   * line" entrance once (docs/design.md §13/§14: 開いた瞬間に線が
   * 描かれる — the same one-shot mechanism `FilesIcon`/`CallsIcon` already
   * use) — `false` (the default) renders fully drawn/opaque at rest. Only
   * `SidebarPanels` ever passes `true`, and only for a panel that was just
   * OPENED (collapsed → open, never on mount, never on collapsing), paired
   * with a `key` there so the animation restarts from 0% on every open. */
  play?: boolean;
}

/**
 * Two overlapping speech bubbles (the back one outline-only, the front one with
 * a line inside) — the sidebar's Conversation panel header and rail icon
 * (docs/design.md §14「レールで見分けるアイコン」). Stays in the bubble family of
 * `CommentsIcon` but is told apart from Threads' single bubble by the two
 * outlines. Plays its entrance once, same lifecycle as `FilesIcon`/`CallsIcon`.
 */
export function ConversationIcon({ size = 14, className, play = false }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${play ? styles.play : styles.rest} ${styles.delayed} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        className={styles.convBack}
        pathLength={1}
        d="M5.6 4.6V3.4a1 1 0 0 1 1-1h6.9a1 1 0 0 1 1 1v4.4a1 1 0 0 1-1 1h-.4v1.8l-1.9-1.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className={styles.convFront}
        pathLength={1}
        d="M2.5 5.4h6.9a1 1 0 0 1 1 1v4.4a1 1 0 0 1-1 1H5.6l-2.5 2v-2h-.6a1 1 0 0 1-1-1V6.4a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className={styles.convLine}
        pathLength={1}
        d="M3.9 8.6h4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
