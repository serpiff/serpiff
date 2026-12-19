import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/** A robot's head with an antenna and ear bolts (docs/design.md §88): one of the bot avatar presets, drawn in the 16-unit viewBox with stroke 1.4; colour from `currentColor`. */
export function RobotIcon({ size = 14, className }: Props) {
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
      <rect x="2.8" y="5.2" width="10.4" height="8" rx="1.6" />
      <path d="M8 5.2V3.2" />
      <circle cx="8" cy="2.3" r=".9" />
      <circle cx="5.9" cy="9.2" r=".55" fill="currentColor" stroke="none" />
      <circle cx="10.1" cy="9.2" r=".55" fill="currentColor" stroke="none" />
      <path d="M0.8 8.2v2.4M15.2 8.2v2.4" />
    </svg>
  );
}
