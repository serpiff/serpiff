import styles from './RunSpinner.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * A small spinning ring for "a Suggestions run is going" marks (Issue #380):
 * the session list's row and the header's session trigger. Decorative — the
 * caller's own `title`/`aria-label` says what it means. Same look as the
 * Suggestions panel's `Running…` ring (`--ai` arc).
 */
export function RunSpinner({ size = 12, className }: Props) {
  return (
    <span
      className={`${styles.spin} ${className ?? ''}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    />
  );
}
