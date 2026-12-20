import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A "chat with an assistant" glyph — the right rail's Claude tab and its heading (docs/design.md §47,
 * §13「レールと 1 区画ずつの表示」; the header bar's right-panel toggle until Issue #988): a rounded
 * speech bubble with a small four-point spark inside. Generic on purpose (not the Claude logo).
 * Coloured by the caller through `currentColor` (`--ai`, like Suggestions and Questions).
 */
export function ClaudeIcon({ size = 14, className }: Props) {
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
        d="M3.2 2.5h9.6a1.7 1.7 0 0 1 1.7 1.7v5.1a1.7 1.7 0 0 1-1.7 1.7H8l-3 2.6v-2.6H3.2a1.7 1.7 0 0 1-1.7-1.7V4.2a1.7 1.7 0 0 1 1.7-1.7z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M8 4.3l.8 1.9 1.9.8-1.9.8L8 9.7l-.8-1.9L5.3 7l1.9-.8z" fill="currentColor" />
    </svg>
  );
}
