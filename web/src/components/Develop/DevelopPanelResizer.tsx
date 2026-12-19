import { useT } from '../../i18n';
import { DEFAULT_DEVELOP_PANEL_WIDTH, developPanelForm, maxDockedDevelopPanelWidth } from '../../lib/developPanel';
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from '../../lib/sidebarWidth';
import { useAppStore } from '../../store';
import resizerStyles from '../SidebarResizer/SidebarResizer.module.css';
import { useResizeDrag } from '../SidebarResizer/useResizeDrag';

const KEYBOARD_STEP = 16;

/**
 * The drag handle on the left edge of the Develop screen's right panel (docs/design.md §68 「画面」): dragging
 * left (or ←) widens it. The width is `developPanelWidth`, 200 to 600px like the sidebar's, and while the
 * panel sits beside the chat the limit is the width that leaves the chat 400px; as a card it is 600px (Issue #1539).
 * Drawn in both forms. The form is held for the length of a drag (`developPanelDragForm`, which `DevelopScreen`
 * reads), so the drag never turns the panel into a card or docks it midway; it is judged afresh on release.
 */
export function DevelopPanelResizer() {
  const t = useT();
  const width = useAppStore((s) => s.developPanelWidth);
  const setWidth = useAppStore((s) => s.setDevelopPanelWidth);
  const windowWidth = useAppStore((s) => s.windowWidth);
  const listWidth = useAppStore((s) => s.developListWidth);
  const heldForm = useAppStore((s) => s.developPanelDragForm);
  const beginDrag = useAppStore((s) => s.beginDevelopPanelDrag);
  const endDrag = useAppStore((s) => s.endDevelopPanelDrag);
  // The resizer is drawn only while a panel is open, so the live form is docked or card.
  const form = heldForm ?? developPanelForm(true, windowWidth, listWidth, width);
  const max = form === 'card' ? MAX_SIDEBAR_WIDTH : maxDockedDevelopPanelWidth(windowWidth, listWidth);
  const drag = useResizeDrag(width, (start, dx) => setWidth(start - dx, max), {
    onStart: () => beginDrag(developPanelForm(true, windowWidth, listWidth, width)),
    onEnd: endDrag,
  });
  return (
    <div
      className={drag.isDragging ? `${resizerStyles.resizer} ${resizerStyles.active}` : resizerStyles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={width}
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={max}
      aria-label={t('develop.panel.resize')}
      tabIndex={0}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onLostPointerCapture={drag.onLostPointerCapture}
      onDoubleClick={() => setWidth(DEFAULT_DEVELOP_PANEL_WIDTH, max)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setWidth(width + KEYBOARD_STEP, max);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setWidth(width - KEYBOARD_STEP, max);
        }
      }}
      title={t('common.resizeHint')}
    />
  );
}
