import { Fragment, useEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';

import type { TerminalTab } from '../../api/types';
import { useT } from '../../i18n';
import { dragBoundary } from '../../lib/terminalLayout';
import { CloseButton } from '../IconButton/CloseButton';
import styles from './TerminalPanes.module.css';

/** How far ArrowLeft/ArrowRight move a boundary per keypress. */
const KEYBOARD_STEP = 16;

/** What a shell is typed first (docs/design.md §47): looked at when waiting for the shell's startup
 * to be over, and consumed when it is typed or dropped. Not consumed (a pane that went away
 * meanwhile) it stays for the next pane of the shell. */
export interface FirstInput {
  peek: () => string | null;
  consume: () => void;
}

export interface PaneViewProps {
  sessionId: number;
  shellId: string;
  token: string;
  focused: boolean;
  onFocus: () => void;
  onTitle: (title: string) => void;
  checkShell: () => Promise<boolean>;
  /** Resolves when the layout the server has includes this shell (the PUTs are through). */
  whenReady: () => Promise<void>;
  takeInitialFocus: () => boolean;
  onReleased: (released: boolean) => void;
  waitForClick: boolean;
  /** What this shell is typed first, once (`null`: nothing, or already taken). */
  firstInput: FirstInput;
}

interface Props {
  sessionId: number;
  token: string;
  tab: TerminalTab;
  /** The tab's focused pane. */
  focusedShell: string;
  View: ComponentType<PaneViewProps>;
  onFocusPane: (shellId: string) => void;
  onClosePane: (shellId: string) => void;
  onTitle: (shellId: string, title: string) => void;
  checkShell: (shellId: string) => Promise<boolean>;
  /** Resolves when the layout the server has includes the shell (the PUT that adds it is through). */
  whenReady: (shellId: string) => Promise<void>;
  /** See `TerminalView`'s `takeInitialFocus`. */
  takeInitialFocus: () => boolean;
  /** See `TerminalView`'s `onReleased` / `waitForClick`. */
  onReleased: (released: boolean) => void;
  waitForClick: boolean;
  /** See `TerminalView`'s `firstInput`, per shell. */
  firstInput: { peek: (shellId: string) => string | null; consume: (shellId: string) => void };
  /** The boundary was dragged (once, on release) or moved with a key. */
  onResize: (sizes: number[]) => void;
}

/**
 * One tab's panes side by side (docs/design.md §27 「タブと分割」): a pane per shell, with a
 * draggable boundary between neighbours. Only the active tab is rendered, so only its xterms exist.
 * A drag shows the new widths as it goes and reports them once, on release.
 */
export function TerminalPanes({
  sessionId,
  token,
  tab,
  focusedShell,
  View,
  onFocusPane,
  onClosePane,
  onTitle,
  checkShell,
  whenReady,
  takeInitialFocus,
  onReleased,
  waitForClick,
  firstInput,
  onResize,
}: Props) {
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ boundary: number; startX: number; start: number[]; sizes: number[] } | null>(null);
  // The handlers read the drag from here: a state would be a render behind in a fast move.
  const dragRef = useRef<typeof drag>(null);
  function updateDrag(next: typeof drag) {
    dragRef.current = next;
    setDrag(next);
  }
  const sizes = drag?.sizes ?? tab.sizes;

  // Closing the panel or the tab mid-drag unmounts the boundary without an `endDrag`.
  useEffect(() => () => document.body.classList.remove(styles.dragging), []);

  const rowWidth = () => rowRef.current?.getBoundingClientRect().width ?? 0;

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>, boundary: number) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    updateDrag({ boundary, startX: e.clientX, start: tab.sizes, sizes: tab.sizes });
    document.body.classList.add(styles.dragging);
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (d === null) return;
    updateDrag({ ...d, sizes: dragBoundary(d.start, d.boundary, e.clientX - d.startX, rowWidth()) });
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (d === null) return;
    updateDrag(null);
    document.body.classList.remove(styles.dragging);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (d.sizes.some((x, i) => x !== d.start[i])) onResize(d.sizes);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>, boundary: number) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next = dragBoundary(tab.sizes, boundary, e.key === 'ArrowLeft' ? -KEYBOARD_STEP : KEYBOARD_STEP, rowWidth());
    if (next.some((x, i) => x !== tab.sizes[i])) onResize(next);
  }

  return (
    <div className={styles.row} ref={rowRef} role="group" aria-label={t('terminal.panes')}>
      {tab.panes.map((shellId, i) => {
        const focused = shellId === focusedShell;
        return (
          <Fragment key={shellId}>
            <div
              className={focused ? `${styles.pane} ${styles.focused}` : styles.pane}
              style={{ flex: `${sizes[i]} 1 0` }}
              data-shell={shellId}
            >
              <View
                key={`${sessionId}:${shellId}`}
                sessionId={sessionId}
                shellId={shellId}
                token={token}
                focused={focused}
                onFocus={() => onFocusPane(shellId)}
                onTitle={(title) => onTitle(shellId, title)}
                checkShell={() => checkShell(shellId)}
                whenReady={() => whenReady(shellId)}
                takeInitialFocus={takeInitialFocus}
                onReleased={onReleased}
                waitForClick={waitForClick}
                firstInput={{ peek: () => firstInput.peek(shellId), consume: () => firstInput.consume(shellId) }}
              />
              {tab.panes.length > 1 && (
                <CloseButton
                  size={20}
                  frame="outline"
                  className={styles.close}
                  onClick={() => onClosePane(shellId)}
                  label={t('terminal.closePane', { n: i + 1 })}
                />
              )}
            </div>
            {i < tab.panes.length - 1 && (
              <div
                className={drag?.boundary === i ? `${styles.boundary} ${styles.active}` : styles.boundary}
                role="separator"
                aria-orientation="vertical"
                aria-label={t('terminal.resizePanes')}
                aria-valuenow={Math.round(sizes[i] * 100)}
                aria-valuemin={0}
                aria-valuemax={100}
                tabIndex={0}
                onPointerDown={(e) => handlePointerDown(e, i)}
                onPointerMove={handlePointerMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onKeyDown={(e) => handleKeyDown(e, i)}
                title={t('common.resizeHint')}
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
}
