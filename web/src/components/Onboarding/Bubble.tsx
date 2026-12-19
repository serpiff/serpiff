import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

import { useThemedSvgSrc } from '../../lib/themedSvg';
import { BUBBLE_ID } from './OnboardingShell';
import styles from './Onboarding.module.css';

interface Props {
  /** ① and ⑤ draw the icon at 200px with a roomier bubble; the others at 88px. */
  large?: boolean;
  children: ReactNode;
}

/**
 * serpiff's icon with a speech bubble on its right (docs/design.md §22 「初回起動の案内」). The
 * image is the existing `favicon.svg`, following the app's theme like `EmptyMark`. The bubble takes
 * the focus when the screen opens, so a screen reader starts at what the screen says (the dialog is
 * labelled by it) the way the consent screen does with its heading.
 */
export function Bubble({ large = false, children }: Props) {
  const rawSrc = '/favicon.svg';
  const src = useThemedSvgSrc(rawSrc);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <div className={large ? `${styles.row} ${styles.rowLarge}` : styles.row}>
      <img
        src={src ?? rawSrc}
        alt=""
        className={large ? `${styles.icon} ${styles.iconLarge}` : styles.icon}
        // Hidden until the themed copy is ready, so the wrong-themed original never flashes (see `EmptyMark`).
        style={src ? undefined : { visibility: 'hidden' }}
      />
      <div id={BUBBLE_ID} ref={ref} tabIndex={-1} className={large ? `${styles.bubble} ${styles.bubbleLarge}` : styles.bubble}>
        <span className={styles.tail} aria-hidden="true" />
        {children}
      </div>
    </div>
  );
}
