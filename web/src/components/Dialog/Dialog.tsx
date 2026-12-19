// The shared modal dialog (docs/design.md §48): the backdrop, the frame, the heading with its ✕, and
// the keys and focus of `useModalDialog`. It is rendered only while open (`open && <Dialog …>`).
// The row of buttons at the bottom is the caller's `ButtonRow` (§46), last in `children`.

import { useId, useImperativeHandle, useRef } from 'react';
import type { ReactNode, Ref } from 'react';

import { CloseButton } from '../IconButton/CloseButton';
import styles from './Dialog.module.css';
import { useModalDialog } from './useModalDialog';
import type { ModalDialogOptions } from './useModalDialog';

export interface DialogProps extends Omit<ModalDialogOptions, 'frameRef'> {
  /** The heading. Left out for a dialog that draws its own: then pass `labelledBy`. */
  title?: ReactNode;
  /** `aria-labelledby` when there is no `title`. */
  labelledBy?: string;
  /** sm 480px, md 560px, lg 760px. */
  size?: 'sm' | 'md' | 'lg';
  role?: 'dialog' | 'alertdialog';
  describedBy?: string;
  /** Beside the heading (a status, a link). */
  headerExtra?: ReactNode;
  /** `gate`: above the consent screen and the onboarding (z-index 1100). */
  layer?: 'app' | 'gate';
  /** Only for placing the frame's own content; it must not override colors or sizes. */
  className?: string;
  /** Stops every key from leaving the dialog through React, Cmd / Ctrl ones too: they reach neither
   * the shortcuts of the panel or diff the dialog is drawn in, nor the App's window / document
   * shortcuts in the bubble phase. Escape and Tab are handled at the document in the capture phase
   * before this. */
  isolateKeys?: boolean;
  /** `data-*` attributes of the frame, keyed without the prefix (`kind` becomes `data-kind`); a
   * `undefined` value leaves the attribute out. */
  frameData?: Record<string, string | undefined>;
  /** The frame element. */
  ref?: Ref<HTMLDivElement>;
  children?: ReactNode;
}

function dataAttributes(data: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data ?? {})) if (v !== undefined) out[`data-${k}`] = v;
  return out;
}

export function Dialog({
  title,
  labelledBy,
  size = 'md',
  role = 'dialog',
  describedBy,
  headerExtra,
  layer = 'app',
  className,
  isolateKeys,
  frameData,
  ref,
  children,
  ...hook
}: DialogProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useImperativeHandle(ref, () => frameRef.current!, []);
  useModalDialog({ frameRef, ...hook });
  const { onClose, busy } = hook;
  // A drag that starts inside and ends on the backdrop must not close.
  const pressedBackdrop = useRef(false);

  return (
    <div
      className={layer === 'gate' ? `${styles.backdrop} ${styles.gate}` : styles.backdrop}
      // Marks the layer for outside-click receivers below it (docs/design.md §48; `isPressOnLayerAbove`).
      data-modal-layer=""
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      // An Escape inside the dialog is never an outer handler's (during IME composition `useModalDialog` leaves it
      // alone, and it must not close what the dialog sits in); window / document capture handlers still see it.
      onKeyDown={isolateKeys ? (e) => e.stopPropagation() : (e) => e.key === 'Escape' && e.stopPropagation()}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget && !busy) onClose?.();
        pressedBackdrop.current = false;
        // Like the frames of today's dialogs: a click here never reaches what the dialog sits in.
        e.stopPropagation();
      }}
    >
      <div
        ref={frameRef}
        className={className ? `${styles.frame} ${className}` : styles.frame}
        {...dataAttributes(frameData)}
        data-size={size}
        role={role}
        aria-modal="true"
        aria-labelledby={title !== undefined ? titleId : labelledBy}
        aria-describedby={describedBy}
        tabIndex={-1}
      >
        {title !== undefined && (
          <DialogHeader id={titleId} extra={headerExtra} onClose={onClose} busy={busy}>
            {title}
          </DialogHeader>
        )}
        {children}
      </div>
    </div>
  );
}

interface DialogHeaderProps {
  /** The heading's id (what the frame's `aria-labelledby` points at). */
  id: string;
  extra?: ReactNode;
  /** The ✕; left out when there is no way to close. */
  onClose?: () => void;
  busy?: boolean;
  children: ReactNode;
}

/** The heading row: `<h2>`, what goes beside it, and the ✕ at the far end (§48). */
export function DialogHeader({ id, extra, onClose, busy, children }: DialogHeaderProps) {
  return (
    <div className={styles.header}>
      <h2 id={id} className={styles.title}>
        {children}
      </h2>
      {extra !== undefined && <div className={styles.extra}>{extra}</div>}
      {onClose && (
        <CloseButton onClick={onClose} disabled={busy} />
      )}
    </div>
  );
}
