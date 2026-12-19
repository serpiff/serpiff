interface Props {
  size?: number;
}

/** A picture frame with a hill and a sun: an attached image that has no thumbnail (docs/design.md §63 "画面"). */
export function ImageIcon({ size = 14 }: Props) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="6" cy="6.5" r="1" fill="currentColor" />
      <path d="M3 12l3.5-3.5 2.5 2.5 1.5-1.5L13 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
