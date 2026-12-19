import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Plays the "big ? draws in, then its dot, then the small sparkle" entrance
   * once — same one-shot mechanism as `SuggestionsIcon`. `false` (the default)
   * renders fully drawn at rest. */
  play?: boolean;
}

/**
 * A big `?` plus the small sparkle from `SuggestionsIcon` — the right panel's
 * Questions heading and rail icon (docs/design.md §14「レールで見分けるアイコン」).
 * Coloured by the caller through `currentColor` (`--ai`).
 */
export function QuestionsIcon({ size = 14, className, play = false }: Props) {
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
        className={styles.quesMark}
        pathLength={1}
        d="M3.4 5.4a3.1 3.1 0 1 1 4.4 2.8c-.9.4-1.4 1.1-1.4 2.1v.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle className={styles.quesDot} cx="6.4" cy="13.2" r=".9" fill="currentColor" />
      <path
        className={styles.quesSmall}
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
