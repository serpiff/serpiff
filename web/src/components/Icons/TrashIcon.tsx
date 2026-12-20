interface Props {
  size?: number;
  className?: string;
}

/**
 * A stroked trash can — the small icon-only action buttons on a
 * `ThreadCard` (`components/DiffView/ThreadCard.tsx`, M4 段階 3b, widened
 * to threads in 段階 4b) use this for Delete (which turns `--danger` on
 * hover via `IconButton`'s `danger` tone, not this icon itself).
 * 14-unit viewBox, matching `EditIcon`'s own doc comment on why it differs
 * from this module's usual 16-unit header-bar icons.
 */
export function TrashIcon({ size = 13, className }: Props) {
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
        d="M2.5 4h9M5.5 4V2.5h3V4M4 4l.6 7.5h4.8L10 4"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
