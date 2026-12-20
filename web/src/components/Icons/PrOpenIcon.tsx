import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * An open pull request: two branch nodes on the left joined by a line, one on the right with an
 * arrow bending toward the top node (the shape of GitHub's own mark, drawn like `MergeIcon` in
 * the 16-unit viewBox with stroke 1.4). The Develop list's and header's PR badge for an open
 * pull request (docs/design.md §59 「ブランチの PR の印」); colour from `currentColor`.
 */
export function PrOpenIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="4" cy="3.6" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="4" cy="12.4" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="12" cy="12.4" r="1.7" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M4 5.3v5.4M12 10.7V6.4c0-1.5-1-2.5-2.5-2.5H7.8M9.4 2.2L7.7 3.9l1.7 1.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
