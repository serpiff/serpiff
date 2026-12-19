import type { ReactNode, Ref } from 'react';

import { SIDEBAR_CARD_ATTR } from '../../lib/sidebarCard';
import { coveredProps } from '../../lib/useCoveredFocusGuard';
import type { SidebarForm } from '../../lib/sidebarLayout';
import { SidebarResizer } from '../SidebarResizer/SidebarResizer';
import styles from './SidebarShell.module.css';

/**
 * The left rail, and the sidebar's open panel with its resizer, in one of the three shapes of
 * docs/design.md §13「並べる・重ねる」(`App.tsx` mounts it once, in the same place for all three, so
 * `children` — the file tree's own state — is never remounted):
 *  - 'docked': the panel beside the diff, with the resizer;
 *  - 'card': the same element taken out of the flow and floated over the diff, right of the rail
 *    and at the same place and size (under the header bar, top to bottom, `width` the saved
 *    width), with the same resizer on its edge (Issue #1539);
 *  - 'closed' (no panel is open): the panel part is `display: none`.
 * The rail (§13「レールと 1 区画ずつの表示」, `showRail`: a session is on screen) is a 40px column
 * that stays in the flow, beside the diff, in all three; `SidebarPanels` draws the icons into it
 * (`railRef`). It is not part of `pairRef`, whose subtree is what loses the focus when the panel closes.
 * `covered` is honoured only as the card: while a pop-out covers the diff the card, which the pop-out's
 * backdrop mostly covers, is dimmed and out of reach — `data-covered` and `aria-hidden` on the card
 * (the CSS draws the dimming; `useCoveredFocusGuard` skips it in Tab and sends focus away from it) —
 * and it stays open (docs/design.md §48「ポップアウトとサイドバーのカード」「覆われた側に `inert` を
 * 使わない」). The rail is covered and dimmed the same way in that state (a click on it would switch the
 * panel under the pop-out); beside a docked panel it stays usable, like the panel.
 * Neither is `inert` (it made typing in the pop-out slow on a big diff), so the dimming `::after` takes
 * the click on the part the pop-out's backdrop does not reach (over the Commits graph column or the
 * terminal) and does nothing; the card's resizer is under that dimming (and `aria-hidden`), so it is out of reach too. The docked panel is beside the pop-out, not
 * under it, and stays usable.
 * Split out of `App.tsx` so Storybook can show the three shapes.
 *
 * `side='right'` is the Develop screen's right panel (docs/design.md §68): the same three shapes
 * mirrored — the panel, with its resizer on its left edge (`resizer`), then the rail at the window's right
 * edge; the card floats left of the rail.
 */
export function SidebarShell({
  form,
  width,
  showRail = false,
  railRef,
  pairRef,
  covered: coveredProp,
  side = 'left',
  resizer,
  children,
}: {
  form: SidebarForm;
  width: number;
  /** Draw the rail's column (a session is on screen); not on the home and Setup screens. */
  showRail?: boolean;
  railRef?: Ref<HTMLDivElement>;
  pairRef?: Ref<HTMLDivElement>;
  covered?: boolean;
  side?: 'left' | 'right';
  /** The drag handle; the Review sidebar's by default. */
  resizer?: ReactNode;
  children: ReactNode;
}) {
  const covered = form === 'card' && coveredProp === true;
  const right = side === 'right';
  const rail = showRail && (
    <div
      ref={railRef}
      className={right ? `${styles.rail} ${styles.railRight}` : styles.rail}
      data-sidebar-rail
      {...coveredProps(covered)}
    />
  );
  const handle = form !== 'closed' && (resizer ?? <SidebarResizer />);
  return (
    <>
      {!right && rail}
      <div
        ref={pairRef}
        className={
          form === 'closed'
            ? `${styles.sidebarPair} ${styles.hidden}`
            : form === 'card'
              ? `${styles.sidebarPair} ${styles.sidebarCard} ${right ? styles.sidebarCardRight : ''}`
              : styles.sidebarPair
        }
        {...(form === 'card' ? { [SIDEBAR_CARD_ATTR]: '' } : {})}
        {...coveredProps(covered)}
      >
        {right && handle}
        <div className={right ? `${styles.sidebar} ${styles.sidebarRight}` : styles.sidebar} style={{ width }}>
          {children}
        </div>
        {!right && handle}
      </div>
      {right && rail}
    </>
  );
}
