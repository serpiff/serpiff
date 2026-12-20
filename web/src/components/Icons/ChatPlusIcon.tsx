import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A speech bubble at the lower left with a small "+" outside it, at the upper
 * right — the Develop list's add-session button on a worktree's first row
 * (Issue #1235, docs/design.md §59 "1 つのワークツリーで複数のセッション"). Same
 * bubble outline as the front bubble of `ConversationIcon` (its sibling: the
 * bubble means a chat), with the bubble left empty. Differs from
 * `CommentPlusIcon`, whose "+" is inside the bubble, by where the "+" sits, so
 * the two are not mistaken for each other, nor for the plain `PlusIcon` of the
 * New worktree buttons.
 */
export function ChatPlusIcon({ size = 14, className }: Props) {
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
        d="M2.5 5.4h6.9a1 1 0 0 1 1 1v4.4a1 1 0 0 1-1 1H5.6l-2.5 2v-2h-.6a1 1 0 0 1-1-1V6.4a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="M12.8 1.2v4M10.8 3.2h4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
