import { useId } from 'react';
import styles from './Icons.module.css';

interface Props {
  size?: number;
  className?: string;
}

/**
 * Two windows, outlined: a removed-red square in front of an added-green one, shifted up and right — what the header's
 * `Open … in New Window` button makes (docs/design.md §89 「画面の中の入口」). Both squares are the same size and
 * unfilled; the back square's line is cut out (a mask) where the front square covers it, so it reads as lying behind,
 * on any button ground. The colours are the diff's line colours (`--diff-inline-*-line`), so the colour-vision palettes
 * recolour it too (§2 「色覚への配慮」).
 */
export function NewWindowIcon({ size = 16, className }: Props) {
  const mask = `new-window-behind-${useId().replace(/:/g, '')}`;
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} className={`${styles.icon} ${className ?? ''}`} aria-hidden="true" focusable="false">
      <defs>
        <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">
          <rect x="0" y="0" width="16" height="16" fill="white" />
          <rect x="0.2" y="4.2" width="11.6" height="11.6" rx="2.6" fill="black" />
        </mask>
      </defs>
      <rect
        x="5.5"
        y="1.5"
        width="9"
        height="9"
        rx="1.5"
        fill="none"
        stroke="var(--diff-inline-added-line)"
        strokeWidth="1.3"
        mask={`url(#${mask})`}
      />
      <rect x="1.5" y="5.5" width="9" height="9" rx="1.5" fill="none" stroke="var(--diff-inline-removed-line)" strokeWidth="1.3" />
    </svg>
  );
}
