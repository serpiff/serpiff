interface Props {
  size?: number;
}

/** A filled square: the chat's stop button (docs/design.md §47 「入力欄の形」). */
export function StopIcon({ size = 14 }: Props) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" />
    </svg>
  );
}
