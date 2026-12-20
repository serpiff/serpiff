import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/** A clock face (docs/design.md §88): one of the bot avatar presets, drawn in the 16-unit viewBox with stroke 1.4; colour from `currentColor`. */
export function ClockIcon({ size = 14, className }: Props) {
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
      <circle cx="8" cy="8" r="5.9" />
      <path d="M8 4.6V8l2.5 1.7" />
    </svg>
  );
}
