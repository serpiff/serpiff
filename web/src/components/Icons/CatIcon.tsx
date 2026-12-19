import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/** A cat's face with whiskers (docs/design.md §88): one of the bot avatar presets, drawn in the 16-unit viewBox with stroke 1.4; colour from `currentColor`. */
export function CatIcon({ size = 14, className }: Props) {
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
      <path d="M3.3 6.4L3 2.4L6.4 4.8Q8 4.3 9.6 4.8L13 2.4L12.7 6.4Q14 8.2 13.4 10.4Q12.3 13.6 8 13.6Q3.7 13.6 2.6 10.4Q2 8.2 3.3 6.4Z" />
      <circle cx="6" cy="8.8" r=".6" fill="currentColor" stroke="none" />
      <circle cx="10" cy="8.8" r=".6" fill="currentColor" stroke="none" />
      <path d="M0.9 9.8H2.6M13.4 9.8H15.1M1.1 11.6L2.7 11.1M14.9 11.6L13.3 11.1" />
    </svg>
  );
}
