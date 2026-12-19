import { useEffect } from 'react';
import type { ReactNode } from 'react';

import { InFooterSlot } from './FooterSlot';
import styles from './Footer.module.css';

interface Props {
  /** The left-aligned area (docs/design.md §38「左: いま何を見ているか」): base…head and SHA, Synced,
   * the language servers (`DiffFooterLeft`). */
  left?: ReactNode;
  /** The right-aligned area (§38「右: 通知のチップ」): `☕` keep awake (§86), the terminal toggle `>_` (Issue #959), `🔔 N`, `✦ N` and `⚠ N`. */
  right?: ReactNode;
}

/** How many `Footer`s are mounted: the toast stack (`Toast.module.css`) rises above the footer while
 * `<html data-footer>` is set, which is a plain attribute selector instead of a `body:has(...)` that
 * would be re-matched against a huge diff DOM. Counted so that two footers mounted at once (a session
 * changing over) leave it set until the last one goes. */
let mountedFooters = 0;

/** The window footer (docs/design.md §38): a left area and a right area in a 26px bar, drawn into
 * the footer slot of `App.tsx` (`InFooterSlot`). */
export function Footer({ left, right }: Props) {
  useEffect(() => {
    mountedFooters += 1;
    document.documentElement.setAttribute('data-footer', '');
    return () => {
      mountedFooters -= 1;
      if (mountedFooters === 0) document.documentElement.removeAttribute('data-footer');
    };
  }, []);
  return (
    <InFooterSlot>
      <div className={styles.footer} role="contentinfo" data-footer>
        <div className={styles.left}>{left}</div>
        <div className={styles.right}>{right}</div>
      </div>
    </InFooterSlot>
  );
}
