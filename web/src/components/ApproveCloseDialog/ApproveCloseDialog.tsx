import { useEffect, useRef, useState } from 'react';

import { useDeleteSession, useSession } from '../../api/queries';
import { useT } from '../../i18n';
import { useCan } from '../../lib/useCan';
import { deleteSessionConfirmingIfDirty } from '../../lib/deleteSessionFlow';
import { closeSession, useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import { Checkbox } from '../Field/Checkbox';
import styles from './ApproveCloseDialog.module.css';

const BODY_ID = 'approve-close-dialog-body';

/**
 * The question after an Approve (Issue #829, docs/design.md §16 「Approve の後のセッションの片付け」):
 * close the session, or delete it too. `PartySnakeHost` opens it (`approveCloseOpenFor`) when the
 * Approve's reaction has finished. Mounted for the whole app like the other dialogs; the body is
 * mounted afresh for every open, so the checkbox always starts off.
 */
export function ApproveCloseDialog() {
  const openFor = useAppStore((s) => s.approveCloseOpenFor);
  if (openFor === null) return null;
  return <ApproveCloseBody key={openFor} sessionId={openFor} />;
}

function ApproveCloseBody({ sessionId }: { sessionId: number }) {
  const t = useT();
  const setOpenFor = useAppStore((s) => s.setApproveCloseOpenFor);
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const appMode = useAppStore((s) => s.appMode);
  const sessionQuery = useSession(sessionId);
  const session = sessionQuery.data;
  const deleteSession = useDeleteSession();
  // "Also delete the session" is not offered from outside (§94): the outward listener does not serve the delete.
  const canDelete = useCan('approveDeleteSession');
  const [alsoDelete, setAlsoDelete] = useState(false);
  // Held from the Delete click until its dirty check / confirmation is answered.
  const [busy, setBusy] = useState(false);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const keepOpen = () => setOpenFor(null);
  async function submit() {
    if (session === undefined || busy) return;
    if (!alsoDelete) {
      setOpenFor(null);
      closeSession();
      return;
    }
    setBusy(true);
    // The confirmation is skipped unless a managed worktree is dirty; the dialog closes once it is
    // confirmed (the session is about to go) and stays on Cancel (or when it could not be asked).
    let done = false;
    try {
      done = await deleteSessionConfirmingIfDirty(session, deleteSession.mutate);
    } catch (err) {
      console.error('deleting the session failed', err);
    } finally {
      if (done) setOpenFor(null);
      else setBusy(false);
    }
  }
  // The session went away or another one was opened underneath: the question no longer applies.
  // The session did not load: nothing to ask about (and the dialog must not hold the keys).
  // The mode left Review (e.g. a CLI open request moved to Develop): the question belongs to Review, so it
  // closes like Keep open (the session stays; it is not asked again on return, §16, Issue #1620).
  useEffect(() => {
    if (selectedSessionId !== sessionId || appMode !== 'review' || sessionQuery.isError) setOpenFor(null);
  }, [selectedSessionId, sessionId, appMode, sessionQuery.isError, setOpenFor]);

  /** Enter anywhere but on one of this dialog's buttons (the checkbox, focus lost or outside) is the
   * primary button; a focused button handles its own Enter. */
  function handleKeyDown(e: KeyboardEvent): boolean {
    const active = document.activeElement;
    if (e.key !== 'Enter' || (active instanceof HTMLButtonElement && dialogRef.current?.contains(active))) return false;
    e.stopImmediatePropagation();
    e.preventDefault();
    void submit();
    return true;
  }

  // Outside Review the dialog lets go of its keys and focus trap in the same render, without waiting for the effect above.
  if (session === undefined || appMode !== 'review') return null;
  const managed = session.worktree_mode === 'managed';
  const prNumber = session.kind.type === 'pull_request' ? session.kind.number : null;

  return (
    <Dialog
      title={t('approveClose.title')}
      size="sm"
      role="alertdialog"
      describedBy={BODY_ID}
      ref={dialogRef}
      busy={busy}
      initialFocus={primaryRef}
      tabSelector="button:not([disabled]), input:not([disabled])"
      onClose={keepOpen}
      onKeyDown={handleKeyDown}
    >
      <p id={BODY_ID} className={styles.body}>
        {prNumber !== null ? t('approveClose.bodyPr', { n: prNumber }) : t('approveClose.body')}
      </p>
      {canDelete && <Checkbox
        className={styles.check}
        checked={alsoDelete}
        disabled={busy}
        onChange={(e) => setAlsoDelete(e.target.checked)}
        label={t('approveClose.alsoDelete')}
        hint={managed ? t('approveClose.managedHint') : undefined}
      />}
      <ButtonRow className={styles.actions}>
        <Button tone="muted" disabled={busy} onClick={keepOpen}>
          {t('approveClose.keepOpen')}
        </Button>
        <Button
          variant="primary"
          tone={alsoDelete ? 'danger' : 'accent'}
          disabled={busy}
          ref={primaryRef}
          onClick={() => void submit()}
        >
          {alsoDelete ? t('common.deleteSession') : t('common.closeSession')}
        </Button>
      </ButtonRow>
    </Dialog>
  );
}
