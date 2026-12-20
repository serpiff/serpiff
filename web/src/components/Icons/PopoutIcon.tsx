import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * Two small diagonal arrows pointing away from the centre, toward opposite
 * corners ("⤢") — the Conversation panel header's pop-out button
 * (`SidebarPanels.tsx`, M4 段階 5 追補, #41, docs/design.md §16
 * "Conversation" "ポップアウト": open the panel larger, as a dialog over the
 * diff). Same diagonal-line-plus-corner-bracket motif `JumpIcon` already
 * uses for a single "go there" arrow, doubled and mirrored here to read as
 * "expand" rather than "jump to one place".
 */
export function PopoutIcon({ size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M7.5 8.5 13 3M9.4 3H13v3.6M8.5 7.5 3 13M3 9.4V13H6.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
