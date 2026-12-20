import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * An eye crossed out by a diagonal slash — the review-request dialog's
 * Dismiss button (Issue #532, docs/design.md §34 「ダイアログ」: "hide this
 * one"). Not an `X`, which would read as the dialog's own close button; not
 * `EyeIcon closed`, which is the hide-viewed toggle's animated state.
 */
export function EyeOffIcon({ size = 14, className }: Props) {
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
        d="M1.8 8S4.2 3.8 8 3.8 14.2 8 14.2 8 11.8 12.2 8 12.2 1.8 8 1.8 8Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.5 13.5 13.5 2.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}
