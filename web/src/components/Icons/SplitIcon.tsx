interface Props {
  size?: number;
}

/**
 * A box divided by a vertical line — the terminal's "split pane to the right" button
 * (docs/design.md §27 「タブと分割」).
 */
export function SplitIcon({ size = 12 }: Props) {
  return (
    <svg viewBox="0 0 12 12" width={size} height={size} aria-hidden="true" focusable="false">
      <rect x="1.5" y="2" width="9" height="8" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.2" />
      <path d="M6 2v8" fill="none" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}
