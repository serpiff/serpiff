import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A speech bubble with a "+" inside — `FileHeader`'s "Comment on this file"
 * button (Issue #801, docs/design.md §16 "ファイル単位のコメント"). Same
 * bubble outline and stroke as `CommentsIcon`, with a plus where that one has
 * its two lines (one glyph family: lines = comments, plus = add one).
 */
export function CommentPlusIcon({ size = 14, className }: Props) {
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
        d="M2.5 2.5h11a1 1 0 0 1 1 1v7.5a1 1 0 0 1-1 1H7l-3.2 2.4V12H2.5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M8 4.9v4.2M5.9 7h4.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
