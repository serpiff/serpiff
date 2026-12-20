import { useCallback, useEffect, useRef, useState } from 'react';

import { useLspScope } from '../../api/queries';
import { currentFullFile, fullFilePaneWidth, isFullFileStale } from '../../lib/fullFile';
import { selectDiffCovered, useAppStore } from '../../store';
import { FullFilePane } from './FullFilePane';
import { FullFileResizer } from './FullFileResizer';
import styles from './FullFileSplit.module.css';

/**
 * `.diffArea`'s row of `children` (the diff) | resizer | the full-file pane (docs/design.md §36),
 * the pane only while it is open. The pane's width is the saved share of this row, cut so the
 * diff keeps its minimum. The dialogs that cover the diff area (Conversation, Check run) sit
 * over this whole row, so the pane is covered (`data-covered`, docs/design.md §48「覆われた側に `inert` を使わない」)
 * with the diff while one is open.
 */
export function FullFileSplit({ sessionId, children, disabled = false, jumpAsPush = false }: { sessionId: number; children: React.ReactNode; /** The narrow screen (docs/design.md §92) has no full-file pane; the saved target is left alone. */ disabled?: boolean; /** The middle has no diff to jump in (the `Files` range, §103): the pane's Ctrl+Shift+click opens in the pane. */ jumpAsPush?: boolean }) {
  const target = useAppStore((s) => currentFullFile(s.fullFile));
  const ratio = useAppStore((s) => s.fullFileRatio);
  const closeFullFile = useAppStore((s) => s.closeFullFile);
  const covered = useAppStore(selectDiffCovered);
  const scope = useLspScope();
  const ref = useRef<HTMLDivElement>(null);
  const [areaPx, setAreaPx] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setAreaPx(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // The line numbers belong to the version the pane was opened in (§36): another version — the
  // other view, or another commit — closes it. (Commits with no commit chosen has none to read.)
  const stale = isFullFileStale(target, scope);

  // × / Esc: if focus was inside the pane, it goes back to the diff (the pane is about to go).
  const close = useCallback(() => {
    const el = ref.current;
    const hadFocus = el?.querySelector('[data-full-file-pane]')?.contains(document.activeElement) ?? false;
    closeFullFile();
    if (hadFocus) el?.querySelector<HTMLElement>('[data-diff-scroll]')?.focus({ preventScroll: true });
  }, [closeFullFile]);

  // A stale pane is not drawn (it asks the server for nothing), and this closes it. If it held
  // focus, the focus fell to the page (`body`) when it unmounted: give it to the diff, but leave
  // it where it is if the reader was on something else (the graph, a tab button).
  useEffect(() => {
    if (!stale) return;
    closeFullFile();
    const active = document.activeElement;
    if (active === null || active === document.body) {
      ref.current?.querySelector<HTMLElement>('[data-diff-scroll]')?.focus({ preventScroll: true });
    }
  }, [stale, closeFullFile]);

  const paneWidth = fullFilePaneWidth(ratio, areaPx);
  return (
    <div className={styles.split} ref={ref}>
      {children}
      {target && !stale && !disabled && areaPx > 0 && (
        <>
          <FullFileResizer areaPx={areaPx} paneWidth={paneWidth} covered={covered} />
          <FullFilePane sessionId={sessionId} target={target} width={paneWidth} covered={covered} onClose={close} jumpAsPush={jumpAsPush} />
        </>
      )}
    </div>
  );
}
