interface Props {
  size?: number;
}

/** An up arrow: the chat's send button (docs/design.md §47 「入力欄の形」). */
export function ArrowUpIcon({ size = 14 }: Props) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path d="M8 13V3.5M3.8 7.4 8 3.2l4.2 4.2" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
