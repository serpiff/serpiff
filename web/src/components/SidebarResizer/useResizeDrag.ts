import { useEffect, useRef, useState } from 'react';

import styles from './SidebarResizer.module.css';

/**
 * The pointer drag of a column resizer, shared by `SidebarResizer` and the full-file pane's
 * `FullFileResizer`: Pointer Events with `setPointerCapture` (a fast drag that outruns the
 * handle keeps getting `pointermove` / `pointerup`), and the `dragging` class on `document.body`
 * for the drag's duration (no text selection, `col-resize` cursor over everything). The drag's
 * starting point is read fresh on every move rather than accumulated, so a jittery sequence
 * can't drift. `startWidth` is read at pointerdown; `onDrag` gets that and the pointer's
 * horizontal distance since.
 */
export function useResizeDrag(
  startWidth: number,
  onDrag: (startWidth: number, dx: number) => void,
  /** Called when a drag starts / ends (pointerup or cancel). */
  hooks?: { onStart?: () => void; onEnd?: () => void },
) {
  const [isDragging, setIsDragging] = useState(false);
  const dragStart = useRef<{ startX: number; startWidth: number } | null>(null);

  const hooksRef = useRef(hooks);
  useEffect(() => {
    hooksRef.current = hooks;
  });

  // The drag is over: reset it and tell `onEnd` (once; a drag that is not on is left alone).
  function finish() {
    if (!dragStart.current) return;
    dragStart.current = null;
    setIsDragging(false);
    hooksRef.current?.onEnd?.();
    document.body.classList.remove(styles.dragging);
  }

  // Unmounting mid-drag (the pane closing, say) must not leave the body class behind, nor the
  // `onEnd` undone — but only for the handle that was being dragged: another handle's unmount
  // (the sidebar's, when `b` closes it during a graph drag) ends nothing.
  useEffect(
    () => () => {
      document.body.classList.remove(styles.dragging);
      if (dragStart.current) hooksRef.current?.onEnd?.();
    },
    [],
  );

  // The window losing focus mid-drag may swallow the pointerup.
  useEffect(() => {
    window.addEventListener('blur', finish);
    return () => window.removeEventListener('blur', finish);
  });

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    // Only the primary button/touch/pen contact starts a drag.
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStart.current = { startX: e.clientX, startWidth };
    setIsDragging(true);
    hooks?.onStart?.();
    document.body.classList.add(styles.dragging);
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    onDrag(dragStart.current.startWidth, e.clientX - dragStart.current.startX);
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStart.current) return;
    finish();
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }

  // The capture can be lost without a pointerup / pointercancel reaching the handle.
  return {
    isDragging,
    onPointerDown,
    onPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
  };
}
