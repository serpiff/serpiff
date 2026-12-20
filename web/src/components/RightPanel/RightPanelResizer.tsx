import { useT } from '../../i18n';
import {
  DEFAULT_RIGHT_PANEL_WIDTH,
  maxRightPanelWidth,
  MIN_RIGHT_PANEL_WIDTH,
  rightPanelWidthFor,
} from '../../lib/rightPanel';
import { useAppStore } from '../../store';
import styles from '../SidebarResizer/SidebarResizer.module.css';
import { useResizeDrag } from '../SidebarResizer/useResizeDrag';

/** How far ← / → move the panel's edge per keypress, in px. */
const KEYBOARD_STEP = 16;

/**
 * The handle on the right panel's left edge (docs/design.md §47): `FullFileResizer`'s behaviour
 * for a column on the right, so dragging left (or ←) widens the panel. The saved value is px;
 * `panelWidth` is the width on screen now (the saved width, cut by the row), so a drag starts
 * from what the reader sees. `mainMin` is what `.main` keeps (it grows by the full-file pane's
 * minimum while that pane is open). Asking for more than the row holds saves the cut width, like the
 * full-file pane's resizer. `rowPx` is the row's width (`.main` plus the panel).
 */
export function RightPanelResizer({ rowPx, panelWidth, mainMin }: { rowPx: number; panelWidth: number; mainMin: number }) {
  const t = useT();
  const setWidth = useAppStore((s) => s.setRightPanelWidth);
  function setPx(px: number) {
    setWidth(rightPanelWidthFor(px, rowPx, mainMin));
  }

  // Dragging left widens the panel (it is the column on the right).
  // The sidebar's shape is held for the length of a drag (§13), as `SidebarResizer` does.
  const beginColumnDrag = useAppStore((s) => s.beginColumnDrag);
  const endColumnDrag = useAppStore((s) => s.endColumnDrag);
  const drag = useResizeDrag(panelWidth, (startWidth, dx) => setPx(startWidth - dx), {
    onStart: beginColumnDrag,
    onEnd: endColumnDrag,
  });

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setPx(panelWidth + KEYBOARD_STEP);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setPx(panelWidth - KEYBOARD_STEP);
    }
  }

  return (
    <div
      className={drag.isDragging ? `${styles.resizer} ${styles.active}` : styles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={panelWidth}
      aria-valuemin={MIN_RIGHT_PANEL_WIDTH}
      aria-valuemax={maxRightPanelWidth(rowPx, mainMin)}
      aria-label={t('rightPanel.resize')}
      tabIndex={0}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onDoubleClick={() => setWidth(DEFAULT_RIGHT_PANEL_WIDTH)}
      onKeyDown={handleKeyDown}
      title={t('common.resizeHint')}
    />
  );
}
