import {
  clampCommitGraphWidth,
  DEFAULT_COMMIT_GRAPH_WIDTH,
  MAX_COMMIT_GRAPH_WIDTH,
  MIN_COMMIT_GRAPH_WIDTH,
} from '../../lib/commitGraphWidth';
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
} from '../../lib/sidebarWidth';
import { maxDockedSidebarWidth, maxGraphWidth, minDiffColumnWidth } from '../../lib/sidebarLayout';
import { useT } from '../../i18n';
import { openRightPanelWidth, useAppStore, selectShownDiffLayout } from '../../store';
import { useSidebarForm } from '../../lib/sidebarCard';
import styles from './SidebarResizer.module.css';
import { useResizeDrag } from './useResizeDrag';

/** How far ArrowLeft/ArrowRight move the sidebar's edge per keypress. */
const KEYBOARD_STEP = 16;

/**
 * The 6px-wide draggable handle between the sidebar and the diff pane
 * (`SidebarShell` renders it right of `.sidebar`). Overlaps the
 * sidebar's own `border-right` (negative `margin-inline` in the CSS module)
 * so it reads as "the border is draggable" rather than as a separate strip
 * next to it.
 *
 * Pointer Events (not mouse events) so touch/pen dragging works the same
 * way, and `setPointerCapture` so a fast drag that outruns the handle's own
 * bounds keeps delivering `pointermove`/`pointerup` to this element instead
 * of losing the drag the moment the cursor crosses into the sidebar or the
 * diff pane.
 */
export function SidebarResizer({ column = 'sidebar' }: { column?: 'sidebar' | 'graph' }) {
  const t = useT();
  // The Commits graph column (docs/design.md §28) is resized by the same
  // handle, with its own saved width and limits.
  const sidebarWidthStored = useAppStore((s) => s.sidebarWidth);
  const setSidebarWidthStored = useAppStore((s) => s.setSidebarWidth);
  const graphWidthStored = useAppStore((s) => s.commitGraphWidth);
  const setGraphWidthStored = useAppStore((s) => s.setCommitGraphWidth);
  const isGraph = column === 'graph';
  const sidebarWidth = isGraph ? graphWidthStored : sidebarWidthStored;
  const setSidebarWidth = isGraph ? setGraphWidthStored : setSidebarWidthStored;
  // docs/design.md §13「並べる・重ねる」: while the sidebar is docked, neither column may take the
  // diff column under its minimum (800px Split, 400px Unified), so the drag never turns the
  // sidebar into a card midway. On the card the limit is the 600px maximum (Issue #1539), and
  // the form is held for the length of a drag (below), judged afresh on release. Only the limit moves; the saved widths are left alone when the
  // window narrows.
  const windowWidth = useAppStore((s) => s.windowWidth);
  const view = useAppStore((s) => s.view);
  const minDiff = minDiffColumnWidth(useAppStore(selectShownDiffLayout));
  const rightPanel = useAppStore(openRightPanelWidth);
  const docked = useSidebarForm() === 'docked';
  const maxWidth = isGraph
    ? maxGraphWidth(windowWidth, sidebarWidthStored, docked, minDiff, MIN_COMMIT_GRAPH_WIDTH, MAX_COMMIT_GRAPH_WIDTH, rightPanel)
    : docked
      ? Math.min(MAX_SIDEBAR_WIDTH, maxDockedSidebarWidth(windowWidth, view, graphWidthStored, minDiff, MIN_SIDEBAR_WIDTH, rightPanel))
      : MAX_SIDEBAR_WIDTH; // the card: the diff's minimum is not subtracted (Issue #1539). `docked` is the held form during a drag, so the limit does not jump.
  const clamp = (width: number) =>
    isGraph ? clampCommitGraphWidth(width, MIN_COMMIT_GRAPH_WIDTH, maxWidth) : clampSidebarWidth(width, MIN_SIDEBAR_WIDTH, maxWidth);
  const defaultWidth = isGraph ? DEFAULT_COMMIT_GRAPH_WIDTH : DEFAULT_SIDEBAR_WIDTH;
  const minWidth = isGraph ? MIN_COMMIT_GRAPH_WIDTH : MIN_SIDEBAR_WIDTH;
  // The sidebar's shape is held for the length of a drag (docs/design.md §13): narrowing the graph
  // column with the sidebar closed or a card must not dock it, and move the column, mid-drag.
  const beginColumnDrag = useAppStore((s) => s.beginColumnDrag);
  const endColumnDrag = useAppStore((s) => s.endColumnDrag);
  const drag = useResizeDrag(sidebarWidth, (startWidth, dx) => setSidebarWidth(clamp(startWidth + dx)), {
    onStart: beginColumnDrag,
    onEnd: endColumnDrag,
  });

  function handleDoubleClick() {
    setSidebarWidth(clamp(defaultWidth));
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setSidebarWidth(clamp(sidebarWidth - KEYBOARD_STEP));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setSidebarWidth(clamp(sidebarWidth + KEYBOARD_STEP));
    }
  }

  return (
    <div
      className={drag.isDragging ? `${styles.resizer} ${styles.active}` : styles.resizer}
      role="separator"
      aria-orientation="vertical"
      aria-valuenow={sidebarWidth}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-label={isGraph ? t('commits.resize') : t('app.resizeSidebar')}
      tabIndex={0}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
      onLostPointerCapture={drag.onLostPointerCapture}
      onDoubleClick={handleDoubleClick}
      onKeyDown={handleKeyDown}
      title={t('common.resizeHint')}
    />
  );
}
