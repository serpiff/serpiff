interface Props {
  size?: number;
}

/** A paperclip: the chat's "attach a file" button (docs/design.md §63 "画面"). */
export function PaperclipIcon({ size = 14 }: Props) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false">
      <path
        d="M10.5 4.5 5.4 9.6a1.6 1.6 0 0 0 2.3 2.3l5-5a3 3 0 0 0-4.2-4.2l-5.1 5.1a4.4 4.4 0 0 0 6.2 6.2l4.2-4.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
