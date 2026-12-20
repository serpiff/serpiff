interface Props {
  size?: number;
}

/**
 * A stroked "⌄" — the terminal panel's "close the panel" button (the shells keep running;
 * docs/design.md §27 「画面」).
 */
export function ChevronDownIcon({ size = 12 }: Props) {
  return (
    <svg viewBox="0 0 12 12" width={size} height={size} aria-hidden="true" focusable="false">
      <path d="M2.5 4.5L6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
