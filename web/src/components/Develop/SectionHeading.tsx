import type { ReactNode } from 'react';

import { useT } from '../../i18n';
import type { GroupMarks } from '../../lib/develop';
import { Chevron } from '../Chevron/Chevron';
import { marksLabel } from '../../lib/marksLabel';
import { ClaudeMark } from './ClaudeMark';
import styles from './DevelopList.module.css';

/**
 * The heading of one of the Develop list's three sections, Chats, Bots and Worktrees (docs/design.md §59 「区画ごとに畳む」): the chevron and the
 * title are one toggle button; `children` (the section's `+`) is a sibling, so its click never folds. Folded, the title is followed by the
 * section's count `(N)` and the strongest mark of its rows is left of the `+` (always: the section's `+` is always shown, so there is no hover swap).
 */
export function SectionHeading({
  title,
  collapsed,
  count,
  marks,
  rowsId,
  onToggle,
  children,
}: {
  title: string;
  collapsed: boolean;
  /** The number the folded heading shows; `undefined` until the list is read (no `(0)` before then). */
  count?: number;
  /** What the rows' Claudes are doing; only read while folded. */
  marks: GroupMarks;
  /** The id of the element that holds the rows (it only exists while unfolded). */
  rowsId: string;
  onToggle: () => void;
  children?: ReactNode;
}) {
  const t = useT();
  const strongest = collapsed ? marks.strongest : null;
  return (
    <div className={styles.heading}>
      <button type="button" className={styles.sectionToggle} aria-expanded={!collapsed} aria-controls={collapsed ? undefined : rowsId} onClick={onToggle}>
        <Chevron open={!collapsed} size={12} />
        <span className={styles.headingText}>{title}</span>
        {collapsed && count !== undefined && <span className={`${styles.headingText} ${styles.sectionCount}`}>({count})</span>}
      </button>
      {strongest !== null && (
        <span className={styles.sectionMark}>
          <ClaudeMark claude={strongest} label={marksLabel(marks.counts, t)} />
        </span>
      )}
      {children}
    </div>
  );
}
