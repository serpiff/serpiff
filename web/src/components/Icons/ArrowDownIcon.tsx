interface Props {
  size?: number;
}

/** A down arrow: the chat's "scroll to bottom" button (docs/design.md §47 "一番下へ移るボタン"). */
export function ArrowDownIcon({ size = 14 }: Props) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d="M8 3v9.5M3.8 8.6 8 12.8l4.2-4.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
