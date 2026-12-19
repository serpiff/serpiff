interface Props {
  size?: number;
  className?: string;
}

/**
 * A stroked file with a ± and an underline inside — the shape of GitHub's
 * `file-diff` octicon (the icon of its "Add a suggestion" button), redrawn
 * like `EditIcon`/`TrashIcon` (14-unit viewBox, 1.4 stroke, 13px) so the
 * comment editor's "Suggest change" button (`DiffView/CommentEditor.tsx`,
 * Issue #375, docs/design.md §16 "Suggested changes") matches the size and
 * weight of a pending comment's Edit/Delete buttons.
 */
export function FileDiffIcon({ size = 13, className }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M3.5 2h4.25L10.5 4.75V12h-7zM7 4.25v3.5M5.25 6h3.5M5.25 9.75h3.5"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
