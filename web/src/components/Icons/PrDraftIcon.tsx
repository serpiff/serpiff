import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A draft pull request: like `PrOpenIcon` but the right-hand side is a ring with two filled dots
 * above it instead of the arrow (the shape of GitHub's git-pull-request-draft). The Develop list's and header's PR badge
 * for a draft pull request (docs/design.md §59 「ブランチの PR の印」); colour from `currentColor`.
 */
export function PrDraftIcon({ size = 14, className }: Props) {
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
      <circle cx="12" cy="3.6" r="1.1" fill="currentColor" />
      <circle cx="12" cy="7.8" r="1.1" fill="currentColor" />
      <path
        d="M4 5.3v5.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
