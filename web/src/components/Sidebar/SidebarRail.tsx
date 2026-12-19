import type { ReactNode } from 'react';

import { useT } from '../../i18n';
import styles from './SidebarRail.module.css';

/** What a rail icon may say beyond the icon: a dot (docs/design.md §13「レールと 1 区画ずつの表示」
 * 「レールの印」). `new` is Threads' New; `failing` and `pending` are Checks' red and yellow (§29); `ai` is Suggestions' unprocessed dot (`--ai`). */
export type RailMark = 'new' | 'failing' | 'pending' | 'ai';

export interface RailItem<Id extends string = string> {
  id: Id;
  /** The hover text and the button's name: the panel's name and the heading's right-end info,
   * e.g. `Files 3/12`. */
  tooltip: string;
  icon: ReactNode;
  /** The id of the element the panel's content is in (`aria-controls`), when it is in the DOM. */
  controls?: string;
  mark?: RailMark | null;
}

/**
 * The left rail, and with `side='right'` the right one (docs/design.md §13「レールと 1 区画ずつの表示」, Issue #988): 40px wide, one icon button
 * per panel this session shows (the caller leaves the hidden ones out). Pressing an icon opens that
 * panel, switches to it, or closes it when it is the open one (`onSelect` decides; this is only the
 * look). The open panel's icon has a vertical line on the rail's inner (right) edge. Presentational:
 * `SidebarPanels` computes the items, and `App` places the `<nav>` it is drawn into (`SidebarShell`).
 */
export function SidebarRail<Id extends string>({
  items,
  active,
  onSelect,
  side = 'left',
  label,
  footer,
}: {
  items: readonly RailItem<Id>[];
  /** The open panel, null while the sidebar is closed. */
  active: Id | null;
  onSelect: (id: Id) => void;
  /** Which edge of the window the rail is on: the open icon's line is on the inner edge. */
  side?: 'left' | 'right';
  /** The group's name; the left rail's by default. */
  label?: string;
  /** Pinned to the rail's bottom, apart from the panels' icons (the left rail's Chrome extension button). */
  footer?: ReactNode;
}) {
  const t = useT();
  return (
    <>
      <div className={styles.rail} role="group" aria-label={label ?? t('sidebar.rail.label')}>
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={item.id === active ? `${styles.railButton} ${styles.railButtonActive} ${side === 'right' ? styles.railButtonActiveRight : ''}` : styles.railButton}
            aria-pressed={item.id === active}
            aria-controls={item.controls}
            aria-label={item.tooltip}
            title={item.tooltip}
            data-rail-panel={item.id}
            onClick={() => onSelect(item.id)}
          >
            {item.icon}
            {item.mark && <span className={`${styles.mark} ${styles[item.mark]}`} data-mark={item.mark} aria-hidden="true" />}
          </button>
        ))}
      </div>
      {/* Not a panel: outside the group of panel buttons. */}
      {footer != null && <div className={styles.railFooter}>{footer}</div>}
    </>
  );
}
