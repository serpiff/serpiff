import styles from './Icons.module.css';

interface Props {
  /** `open`: a ring with a dot; `completed`: a ring with a check; `skipped`: a ring with a slash (not planned, duplicate). */
  kind: 'open' | 'completed' | 'skipped';
  size?: number;
  className?: string;
}

/**
 * An Issue's state mark for the Details panel's Development rows (Issue #1057, docs/design.md §56). Drawn like
 * `ReviewApprovedIcon`; the colour is `currentColor`, which the caller sets (green, purple or grey).
 */
export function IssueStateIcon({ kind, size = 14, className }: Props) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
      data-issue-kind={kind}
    >
      <circle cx="8" cy="8" r="6.3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      {kind === 'open' && <circle cx="8" cy="8" r="1.6" fill="currentColor" />}
      {kind === 'completed' && (
        <path d="M5 8.2 L7.1 10.3 L11.2 5.9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      )}
      {kind === 'skipped' && <path d="M5.6 10.4 L10.4 5.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />}
    </svg>
  );
}
