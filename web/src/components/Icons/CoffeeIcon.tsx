import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Draws the two wavy wisps of steam above the cup (the keep-awake button shows them only while on). */
  steam?: boolean;
}

/**
 * A coffee cup with steam — the Develop footer's "keep the Mac awake" button (docs/design.md §86
 * "画面"). Same 16-unit viewBox and 1.4 stroke as the other line icons: the cup, its handle and, with
 * `steam`, two wavy wisps above it.
 */
export function CoffeeIcon({ size = 14, className, steam = false }: Props) {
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
        d="M2.5 7h8v3.2a3 3 0 0 1-3 3h-2a3 3 0 0 1-3-3V7z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="M10.5 8h1.2a1.8 1.8 0 0 1 0 3.6h-1.4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      {steam && (
        <path
          data-steam=""
          d="M5 5.4c-.9-.7-.9-1.6 0-2.3s.9-1.6 0-2.3M8 5.4c-.9-.7-.9-1.6 0-2.3s.9-1.6 0-2.3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
