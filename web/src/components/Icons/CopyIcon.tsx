import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * Two overlapping rounded-corner squares, stroked (no fill) — the copy
 * button next to a command box (Issue #130 stage 1's header-bar
 * missing-language popover, `components/DiffView/LspSetupNotice.tsx`).
 * Swapped for a `CheckIcon` (green `--ok`) for 1.5s after a successful
 * copy, same pattern `PlusIcon`/`CloseIcon` already establish for a small
 * stroked glyph at this size. `className`/`Icons.module.css`'s `.icon`
 * (block, `flex-shrink: 0`) — same convention as `CheckIcon`'s own — so it
 * sits in `LspSetupNotice`'s copy button the same way every other icon sits
 * in its own button.
 */
export function CopyIcon({ size = 12, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="6"
        y="6"
        width="8"
        height="8"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M4.5 10.5H2.5C1.9477 10.5 1.5 10.0523 1.5 9.5V2.5C1.5 1.9477 1.9477 1.5 2.5 1.5H9.5C10.0523 1.5 10.5 1.9477 10.5 2.5V4.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
