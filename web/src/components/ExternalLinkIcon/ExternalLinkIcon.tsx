interface Props {
  size?: number;
  className?: string;
}

/**
 * "Open in new" — a square with an arrow leaving its top-right corner.
 * This app's one mark for an EXTERNAL jump (a browser tab / the system
 * browser), used by the PR-link icon in `SessionList.tsx` (the header
 * trigger and each pull-request row — M4 "PR へのリンク", #72,
 * docs/design.md §14). Distinct from the peek header's `JumpIcon` (`↗`,
 * `components/Icons/`), which is an INTERNAL jump within the app (to the
 * main diff) and stays a plain diagonal arrow.
 *
 * Same 16px viewBox / `currentColor` stroke convention as the icons under
 * `components/Icons/` (this one lives in its own directory rather than
 * that shared one — see #72's own notes), so it inherits whatever text
 * color its container sets (muted at rest, full `--text` on hover, same
 * as the header's other icon buttons).
 */
export function ExternalLinkIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M12 8.7v4a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 12.7V5.3a1.3 1.3 0 0 1 1.3-1.3H8M10 2h4v4M6.7 9.3 14 2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
