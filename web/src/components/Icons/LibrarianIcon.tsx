import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/** An open book (docs/design.md §88): one of the bot avatar presets, drawn in the 16-unit viewBox with stroke 1.4; colour from `currentColor`. */
export function LibrarianIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M8 4.6C6.6 3.3 4.4 3.1 2.2 3.6v9.2c2.2-.5 4.4-.3 5.8 1 1.4-1.3 3.6-1.5 5.8-1V3.6c-2.2-.5-4.4-.3-5.8 1z" />
      <path d="M8 4.6v9.2" />
    </svg>
  );
}
