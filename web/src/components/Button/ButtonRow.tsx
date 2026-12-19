import type { ReactNode } from 'react';

import styles from './Button.module.css';

interface Props {
  /** Things that sit at the left end: a hint, a count, a link. */
  start?: ReactNode;
  /** Only for the outer placement (margin etc.). */
  className?: string;
  /** In order, left to right: put [secondary, primary] so the primary is at the right end. */
  children?: ReactNode;
}

/**
 * A row of buttons (docs/design.md §46): right-aligned, 8px apart, no divider.
 * `start` goes to the left end.
 */
export function ButtonRow({ start, className, children }: Props) {
  return (
    <div className={className ? `${styles.row} ${className}` : styles.row}>
      {start != null && start !== false && start !== '' && <div className={styles.start}>{start}</div>}
      <div className={styles.buttons}>{children}</div>
    </div>
  );
}
