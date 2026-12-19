import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/** A letter (an envelope with its flap) (docs/design.md §88): one of the bot avatar presets, drawn in the 16-unit viewBox with stroke 1.4; colour from `currentColor`. */
export function MessengerIcon({ size = 14, className }: Props) {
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
      <rect x="1.8" y="3.4" width="12.4" height="9.2" rx="1.3" />
      <path d="M2.4 4.4L8 8.6l5.6-4.2" />
    </svg>
  );
}
