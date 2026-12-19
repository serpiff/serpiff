import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A repository: a book with its cover, spine, pages and a bookmark ribbon (the
 * shape of GitHub's own repository mark, drawn like `PrOpenIcon` in the 16-unit viewBox with
 * stroke 1.4). What the Develop list's repository heading shows in place of the owner's avatar when it cannot be
 * read (docs/design.md §59 「リポジトリの見出し」);
 * colour from `currentColor`.
 */
export function RepoIcon({ size = 14, className }: Props) {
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
        d="M3 12V3.5A1.5 1.5 0 0 1 4.5 2H13v11.5h-3M13 10.5H4.5a1.5 1.5 0 0 0 0 3M6.5 10.5V15l1.25-1L9 15v-4.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
