import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Plays the "big sparkle draws in, then the small one" entrance once —
   * same one-shot mechanism as `ConversationIcon` (only `SidebarPanels`
   * passes `true`, for a panel that was just opened, with a changing `key`).
   * `false` (the default) renders fully drawn at rest. */
  play?: boolean;
}

/**
 * A four-pointed sparkle (✦) plus a small one — the sidebar's Suggestions
 * panel header and the `✦ Claude` mark (Issue #347, docs/design.md §24
 * "画面"). Coloured by the caller through `currentColor` (`--ai`).
 */
export function SuggestionsIcon({ size = 14, className, play = false }: Props) {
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
        className={styles.sugBig}
        pathLength={1}
        d="M6.5 2 7.9 6.1 12 7.5 7.9 8.9 6.5 13 5.1 8.9 1 7.5 5.1 6.1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className={styles.sugSmall}
        pathLength={1}
        d="M12.5 1.8 13.1 3.4 14.7 4 13.1 4.6 12.5 6.2 11.9 4.6 10.3 4 11.9 3.4z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
