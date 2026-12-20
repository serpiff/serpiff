import { useId } from 'react';

import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
  /** Pinned: the outline is filled with `currentColor` and the inner dot is cut out (a mask, so
   * it shows whatever is behind it), so the two states differ by shape, not only by colour. */
  filled?: boolean;
}

/**
 * A small map-pin glyph — `CallsTree`'s root row's 📌 button (M3 段階 4:
 * "pins" the Calls tab's root instead of letting it follow the cursor).
 * The icon draws the state itself (docs/design.md §14, §51 `stateInIcon`):
 * an outline with a solid dot when unpinned, a filled body with the dot
 * cut out when `filled` (pinned).
 */
export function PinIcon({ size = 12, className, filled = false }: Props) {
  const maskId = useId();
  const body = 'M8 1.4c-2.3 0-4.1 1.8-4.1 4.1 0 3.1 4.1 8.1 4.1 8.1s4.1-5 4.1-8.1c0-2.3-1.8-4.1-4.1-4.1z';
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`${styles.icon} ${className ?? ''}`}
      aria-hidden="true"
      focusable="false"
    >
      {filled && (
        <mask id={maskId}>
          <rect width="16" height="16" fill="white" />
          <circle cx="8" cy="5.5" r="1.6" fill="black" />
        </mask>
      )}
      <path
        d={body}
        fill={filled ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
        mask={filled ? `url(#${maskId})` : undefined}
      />
      {!filled && <circle cx="8" cy="5.5" r="1.5" fill="currentColor" />}
    </svg>
  );
}
