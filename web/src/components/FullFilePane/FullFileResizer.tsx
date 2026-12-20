import { useT } from '../../i18n';
import { clampFullFileRatio, DEFAULT_FULL_FILE_RATIO, fullFileRatioFor, MAX_FULL_FILE_RATIO, MIN_FULL_FILE_RATIO } from '../../lib/fullFile';
import { coveredProps } from '../../lib/useCoveredFocusGuard';
import { useAppStore } from '../../store';
import styles from '../SidebarResizer/SidebarResizer.module.css';
import { useResizeDrag } from '../SidebarResizer/useResizeDrag';

/** How far ← / → move the pane's edge per keypress, in px. */
const KEYBOARD_STEP = 16;

/**
 * The handle between the diff and the full-file pane (docs/design.md §36): `SidebarResizer`'s
 * behaviour for a column on the right, so dragging left (or ←) widens the pane. The saved value
 * is a share of the diff area (`areaPx`), not px; `paneWidth` is the width on screen now (the
 * saved share, cut by the minimums), so a drag starts from what the reader sees. Looks and
 * drags like `SidebarResizer` (same CSS module and `useResizeDrag`). `covered`: a pop-out covers
 * the diff area, so the handle is covered with the pane (`data-covered`, `aria-hidden`).
 */
export function FullFileResizer({ areaPx, paneWidth, covered = false }: { areaPx: number; paneWidth: number; covered?: boolean }) {
  const t = useT();
  const ratio = useAppStore((s) => s.fullFileRatio);
  const setRatio = useAppStore((s) => s.setFullFileRatio);
  function setWidth(px: number) {
    setRatio(fullFileRatioFor(px, areaPx));
  }

  // Dragging left widens the pane (it is the column on the right).
  const drag = useResizeDrag(paneWidth, (startWidth, dx) => setWidth(startWidth - dx));

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setWidth(paneWidth + KEYBOARD_STEP);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setWidth(paneWidth - KEYBOARD_STEP);
    }
  }

  return (
    <div
      className={drag.isDragging ? `${styles.resizer} ${styles.active}` : styles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={Math.round(clampFullFileRatio(ratio) * 100)}
      aria-valuemin={Math.round(MIN_FULL_FILE_RATIO * 100)}
      aria-valuemax={Math.round(MAX_FULL_FILE_RATIO * 100)}
      aria-label={t('diff.fullFile.resize')}
      tabIndex={0}
      {...coveredProps(covered)}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onDoubleClick={() => setRatio(DEFAULT_FULL_FILE_RATIO)}
      onKeyDown={handleKeyDown}
      title={t('common.resizeHint')}
    />
  );
}
