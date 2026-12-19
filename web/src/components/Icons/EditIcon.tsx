interface Props {
  size?: number;
  className?: string;
}

/**
 * A stroked pencil — the small icon-only action buttons on a
 * `ThreadCard` (`components/DiffView/ThreadCard.tsx`, M4 段階 3b, widened
 * to threads in 段階 4b) use this for Edit. 14-unit viewBox (not this
 * module's usual 16), matching the mock exactly: these sit inside a 20px
 * button, smaller than the header bar's 22px ones.
 */
export function EditIcon({ size = 13, className }: Props) {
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
      <path d="M9.5 2.5l2 2L5 11H3V9z" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
