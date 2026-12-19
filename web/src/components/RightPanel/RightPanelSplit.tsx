import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { currentFullFile } from '../../lib/fullFile';
import { rightPanelMainMin, rightPanelWidth } from '../../lib/rightPanel';
import { useReturnFocusWhenRightPanelChanges } from '../../lib/rightPanelFocus';
import { useAppStore } from '../../store';
import { RightPanel } from './RightPanel';
import { RightPanelResizer } from './RightPanelResizer';
import { useShownRightTab } from './useRightPanelInfo';
import styles from './RightPanelSplit.module.css';

/**
 * `.body`'s row of `children` (`.main`: the diff and the terminal) | resizer | the right panel
 * (docs/design.md §47), the panel only while `open` (a tab is open, `rightPanelTab`) and a session is on
 * screen (`available`); closed, it stays mounted but hidden and takes no width. The panel's width is the saved one, cut so `.main` keeps its minimum.
 * Nothing is drawn before the row is measured (like `FullFileSplit`). The rail (§13「レールと 1
 * 区画ずつの表示」) is not in this row but a column of `.body` beside it (`App`), so the row, and
 * `rightPanelWidth`'s arithmetic, are as they were. The shown tab's content is `RightPanel`'s,
 * for `sessionId`; the focus goes back to the diff when it goes away.
 */
export function RightPanelSplit({
  available,
  sessionId = null,
  children,
}: {
  available: boolean;
  sessionId?: number | null;
  children: React.ReactNode;
}) {
  const open = useAppStore((s) => s.rightPanelTab !== null);
  const saved = useAppStore((s) => s.rightPanelWidth);
  // The full-file pane (§36) sits in `.main`'s diff area: while it is open `.main` keeps room for it too.
  const fullFileOpen = useAppStore((s) => currentFullFile(s.fullFile) !== null);
  const mainMin = rightPanelMainMin(fullFileOpen);
  const ref = useRef<HTMLDivElement>(null);
  const [rowPx, setRowPx] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setRowPx(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const width = rightPanelWidth(saved, rowPx, mainMin);
  const shown = useShownRightTab();
  const measured = available && rowPx > 0;
  const drawn = open && measured;
  useReturnFocusWhenRightPanelChanges(drawn ? shown : null);
  // Publishes what is drawn (0 while closed) for Party Snake's stage, which keeps clear of it.
  const setDrawnWidth = useAppStore((s) => s.setRightPanelDrawnWidth);
  useLayoutEffect(() => {
    setDrawnWidth(drawn ? width : 0);
    return () => setDrawnWidth(0);
  }, [drawn, width, setDrawnWidth]);
  return (
    <div className={styles.split} ref={ref}>
      {children}
      {/* Mounted (hidden, no width) while closed too, for the tabs' state; the resizer only when open. */}
      {measured && (
        <>
          {drawn && <RightPanelResizer rowPx={rowPx} panelWidth={width} mainMin={mainMin} />}
          <RightPanel width={width} sessionId={sessionId} hidden={!drawn} />
        </>
      )}
    </div>
  );
}
