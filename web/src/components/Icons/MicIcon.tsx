interface Props {
  size?: number;
}

/** A microphone: the chat's voice input button (docs/design.md §82 「入力欄での操作」). */
export function MicIcon({ size = 14 }: Props) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M3.5 7.75a4.5 4.5 0 0 0 9 0M8 12.25v2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
