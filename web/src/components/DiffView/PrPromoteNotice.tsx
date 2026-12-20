// The "PR #N was opened for this branch" row of the footer's "⚠ N" list
// (Issue #47, docs/design.md §1「ブランチセッションの PR への昇格」の「通知
// （web）」), shaped like `LspTrustNotice.tsx` (docs/design.md §7「一覧の行の
// 操作」): the row carries its text, the PR's title and ONE icon button; the
// choice itself (`Keep as branch` / `Switch to PR`) is in a nested popover
// that button opens. When the PR already has a session, there is no choice:
// the button is `Open that session` and opens nothing. The wording and the
// failure branching are `lib/prPromoteNotice.ts`'s; this file wires them to
// the API.
//
// Switch sends `POST .../promote` and, on success, invalidates the WHOLE
// session plus the sidebar list — `sessionUpdatedScope` doesn't look at the
// session's kind, so the SSE `session_updated` alone would leave the old
// kind on screen. A 409 with `existing_session_id` turns the row into the
// `Open that session` form at once (closing the popover and moving focus to
// the row's button); any other 409 (the candidate changed) refetches the
// session and shows the server's message meanwhile; every other failure
// shows its message in the popover and leaves the buttons pressable again.

import { useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import { dismissPromotion, promoteSession } from '../../api/client';
import { invalidateAfterPromotion, keys, markManualPromotion } from '../../api/queries';
import type { PrCandidate, SessionId } from '../../api/types';
import { useT } from '../../i18n';
import type { NoticeTone } from '../../lib/headerNotices';
import {
  classifyPromoteFailure,
  dismissFailureMessage,
  prPromoteExistingSessionId,
  prPromoteHeading,
  prPromoteKeptNote,
} from '../../lib/prPromoteNotice';
import { CloseButton } from '../IconButton/CloseButton';
import { CloseIcon } from '../Icons/CloseIcon';
import { HistoryForwardIcon } from '../Icons/HistoryForwardIcon';
import { JumpIcon } from '../Icons/JumpIcon';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Popover } from '../Popover/Popover';
import sharedStyles from './LspSetupNotice.module.css';
import { NoticeRow, NoticeRowButton } from './NoticeRow';
import styles from './PrPromoteNotice.module.css';

interface ViewProps {
  candidate: PrCandidate;
  /** An id learned from a 409 before the session was refetched. */
  conflictSessionId: SessionId | null;
  busy: boolean;
  error: string | null;
  tone: NoticeTone;
  /** The list popover's Close button — where focus goes if the popover
   * closes because the row's button scrolled out of the list's view. */
  listCloseRef: RefObject<HTMLButtonElement | null>;
  onKeep: () => void;
  onSwitch: () => void;
  onOpenExisting: (id: SessionId) => void;
  /** Starts with the popover open (stories). */
  defaultOpen?: boolean;
}

/** The row and its popover without any query — what the stories render. */
export function PrPromoteNoticeView({
  candidate,
  conflictSessionId,
  busy,
  error,
  tone,
  listCloseRef,
  onKeep,
  onSwitch,
  onOpenExisting,
  defaultOpen = false,
}: ViewProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const existingId = prPromoteExistingSessionId(candidate, conflictSessionId);

  // A 409 that names the session turns this into the `Open that session`
  // row: the popover has nothing left to offer (render-time adjustment).
  if (existingId !== null && open) setOpen(false);
  // The popover's buttons went away with it, so focus (on <body> now) goes
  // to the row's button, which stays mounted and just changes its role.
  const prevExistingId = useRef(existingId);
  useLayoutEffect(() => {
    const was = prevExistingId.current;
    prevExistingId.current = existingId;
    if (was === null && existingId !== null) {
      const active = document.activeElement;
      if (active === null || active === document.body) anchorRef.current?.focus();
    }
  }, [existingId]);

  return (
    <NoticeRow tone={tone} text={prPromoteHeading(candidate, t, existingId)} description={candidate.title}>
      {existingId !== null ? (
        <NoticeRowButton
          ref={anchorRef}
          label={t('common.openThatSession')}
          icon={<JumpIcon size={13} />}
          onClick={() => onOpenExisting(existingId)}
        />
      ) : (
        <NoticeRowButton
          ref={anchorRef}
          label={t('diff.prPromote.switch')}
          icon={<HistoryForwardIcon size={13} />}
          onClick={() => setOpen((o) => !o)}
          expanded={open}
        />
      )}
      {open && (
        <PrPromotePopover
          anchorRef={anchorRef}
          listCloseRef={listCloseRef}
          candidate={candidate}
          busy={busy}
          error={error}
          onClose={() => setOpen(false)}
          onKeep={onKeep}
          onSwitch={onSwitch}
        />
      )}
    </NoticeRow>
  );
}

interface PopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  listCloseRef: RefObject<HTMLButtonElement | null>;
  candidate: PrCandidate;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onKeep: () => void;
  onSwitch: () => void;
}

/** Closes on Escape or an outside pointerdown through `Popover` (`usePopoverDismiss`, docs/design.md §49);
 * × and those only CLOSE it — never choose. */
function PrPromotePopover({ anchorRef, listCloseRef, candidate, busy, error, onClose, onKeep, onSwitch }: PopoverProps) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  function onAnchorScrolledOut() {
    const focusInside = panelRef.current?.contains(document.activeElement) ?? false;
    onClose();
    if (focusInside) listCloseRef.current?.focus();
  }

  return (
    <Popover
      anchorRef={anchorRef}
      bodyRef={bodyRef}
      ref={panelRef}
      role="dialog"
      aria-label={t('common.prNumber', { n: candidate.number })}
      onClose={onClose}
      onAnchorScrolledOut={onAnchorScrolledOut}
    >
      {(close) => (
        <>
          <div className={sharedStyles.header}>
            <span className={sharedStyles.heading}>{t('common.prNumber', { n: candidate.number })}</span>
            <CloseButton size={20} onClick={close} />
          </div>
          <div className={sharedStyles.body} ref={bodyRef}>
            <div className={sharedStyles.section}>
              <div className={sharedStyles.description}>{candidate.title}</div>
              <div className={sharedStyles.description}>{prPromoteKeptNote(t)}</div>
              <ButtonRow>
                <Button focusRing="inside" tone="muted" size="sm" disabled={busy} onClick={onKeep}>
                  {t('diff.prPromote.keep')}
                </Button>
                <Button focusRing="inside" variant="primary" size="sm" disabled={busy} onClick={onSwitch}>
                  {t('diff.prPromote.switchToPr')}
                </Button>
              </ButtonRow>
              {error !== null && (
                <div className={styles.errorRow} role="alert">
                  <span className={styles.dangerMark}>
                    <CloseIcon size={12} />
                  </span>
                  <span>{error}</span>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </Popover>
  );
}

interface Props {
  candidate: PrCandidate;
  sessionId: number;
  tone: NoticeTone;
  listCloseRef: RefObject<HTMLButtonElement | null>;
  /** `Open that session`: the list closes, the session is selected and the
   * diff pane takes focus (`NoticesOverflowChip.tsx`). */
  onOpenSession: (id: SessionId) => void;
}

export function PrPromoteNoticeRow({ candidate, sessionId, tone, listCloseRef, onOpenSession }: Props) {
  const t = useT();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflictSessionId, setConflictSessionId] = useState<SessionId | null>(null);

  // A different candidate (another PR, or the session itself changed) starts
  // from a clean row — render-time adjustment, same shape as
  // `NoticesOverflowChip.tsx`'s session switch.
  const key = `${sessionId}:${candidate.number}`;
  const [prevKey, setPrevKey] = useState(key);
  if (key !== prevKey) {
    setPrevKey(key);
    setBusy(false);
    setError(null);
    setConflictSessionId(null);
  }

  function refetchSession() {
    return qc.invalidateQueries({ queryKey: keys.session(sessionId), exact: true });
  }

  async function handleSwitch() {
    if (busy) return;
    setBusy(true);
    setError(null);
    // The Switch's own UI is the announcement: no toast for the kind change it brings.
    const unmark = markManualPromotion(sessionId);
    try {
      await promoteSession(sessionId, candidate.number);
    } catch (err) {
      unmark();
      const failure = classifyPromoteFailure(err, t);
      if (failure.kind === 'existing') {
        setConflictSessionId(failure.sessionId);
        void refetchSession();
      } else if (failure.kind === 'refetch') {
        setError(failure.message);
        void refetchSession();
      } else {
        setError(failure.message);
      }
      setBusy(false);
      return;
    }
    // The kind changed: everything under the session is stale, and so is the
    // sidebar's row (`sessionUpdatedScope` doesn't see a kind change).
    // The mark is not lifted here: `reconcilePromotion` consumes it when it sees the PR.
    await invalidateAfterPromotion(qc, sessionId);
    setBusy(false);
  }

  async function handleKeep() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await dismissPromotion(sessionId, candidate.number);
      await refetchSession();
    } catch (err) {
      setError(dismissFailureMessage(err, t));
    }
    setBusy(false);
  }

  return (
    <PrPromoteNoticeView
      candidate={candidate}
      conflictSessionId={conflictSessionId}
      busy={busy}
      error={error}
      tone={tone}
      listCloseRef={listCloseRef}
      onKeep={() => void handleKeep()}
      onSwitch={() => void handleSwitch()}
      onOpenExisting={onOpenSession}
    />
  );
}
