import type { HTMLAttributes, ReactNode } from 'react';

import styles from './Badge.module.css';

export type BadgeTone = 'accent' | 'changed' | 'danger' | 'faint' | 'muted';

type Look =
  | {
      /** A frame in the text's own colour (`currentColor`). */
      look: 'outline';
      /** `accent` / `changed` / `danger` flag a state (600); `faint` / `muted` only label (400). */
      tone: BadgeTone;
    }
  | {
      /** A `--hover-bg` fill with `--text-muted` text. */
      look: 'soft';
      tone?: never;
    };

type Props = Look &
  Omit<HTMLAttributes<HTMLSpanElement>, 'className' | 'children'> & {
    /** Monospace text (the `L` / `R` of a side mark). */
    mono?: boolean;
    /** Only for the outer placement (margin, vertical-align); never overrides the look (docs/design.md §46). */
    className?: string;
    children: ReactNode;
  };

/**
 * The small label inside a row or card (docs/design.md §53): one size (10.5px, 16px high, 6px of
 * padding), two looks. `title`, `aria-*` and the other span props pass through.
 */
export function Badge({ look, tone, mono = false, className, children, ...rest }: Props) {
  return (
    <span
      {...rest}
      className={className ? `${styles.badge} ${className}` : styles.badge}
      data-look={look}
      data-tone={look === 'outline' ? tone : undefined}
      data-mono={mono ? 'true' : undefined}
    >
      {children}
    </span>
  );
}
