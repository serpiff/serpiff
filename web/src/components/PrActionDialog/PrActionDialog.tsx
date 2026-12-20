import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import {
  keys,
  useClosePullRequest,
  useConvertPullRequestToDraft,
  useMarkPullRequestReady,
  useMergeInfo,
  useReopenPullRequest,
  useSession,
} from '../../api/queries';
import { useT } from '../../i18n';
import { sessionPrTarget } from '../../lib/develop';
import { submitInBackground } from '../../lib/detailsWrites';
import {
  prActionBlock,
  prActionDescription,
  prActionLabel,
  prActionTitle,
} from '../../lib/prActions';
import type { PrAction } from '../../lib/prActions';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import styles from './PrActionDialog.module.css';

/**
 * The confirmation of a Details panel row (Close / Reopen / Convert to draft / Ready for review, Issue #1167,
 * docs/design.md §68 「draft ⇄ ready for review」, §16 「マージと close」). Reads `prActionRequest` from the store
 * and renders `null` while there is none; `App.tsx` mounts it unconditionally. Opening it reads the merge box
 * (`GET merge`): without the permission, or when GitHub's state is no longer the one the button was drawn for, the
 * reason shows and the button cannot be pressed. Pressing the button closes it at once and the write goes on in the
 * background (`submitInBackground`, §54 「送ったら閉じる」): the Details panel's row says it is going out, and a
 * failure is the line above the rows (`PrActionsSection`) with Retry. The write itself refreshes the lists and the
 * session, as the merge dialog's writes do.
 */
export function PrActionDialog() {
  const request = useAppStore((s) => s.prActionRequest);
  if (request === null) return null;
  // Keyed, so every open starts clean (its own read, no old error).
  return <PrActionConfirm key={`${request.sessionId}:${request.action}`} sessionId={request.sessionId} action={request.action} />;
}

/** Where the focus goes when its row is gone and it fell to the page: the first line of the Details panel's actions. */
const firstActionRow = () => document.querySelector<HTMLElement>('[data-details-section="prActions"] button');

function useActionMutation(action: PrAction) {
  const close = useClosePullRequest();
  const reopen = useReopenPullRequest();
  const draft = useConvertPullRequestToDraft();
  const ready = useMarkPullRequestReady();
  return { close, reopen, draft, ready }[action];
}

function PrActionConfirm({ sessionId, action }: { sessionId: number; action: PrAction }) {
  const t = useT();
  const setRequest = useAppStore((s) => s.setPrActionRequest);
  const sessionQuery = useSession(sessionId);
  const session = sessionQuery.data;
  const target = session === undefined ? null : sessionPrTarget(session);
  const mergeQuery = useMergeInfo(sessionId, target !== null);
  const mutation = useActionMutation(action);
  const qc = useQueryClient();
  // Set synchronously: two quick clicks cannot both pass a `disabled` that only follows the next render.
  const inFlight = useRef(false);
  // The first focus: Cancel, so an Enter right after opening confirms nothing.
  const cancelRef = useRef<HTMLButtonElement>(null);

  // No pull request any more (the session went, or its pull request is not known): nothing to act on.
  const notPullRequest = session !== undefined && target === null;
  useEffect(() => {
    if (notPullRequest) setRequest(null);
  }, [notPullRequest, setRequest]);

  const info = mergeQuery.data ?? null;
  const reading = info === null && mergeQuery.error === null;
  const block = info === null ? null : prActionBlock(action, info);
  const canPress = info !== null && block === null;

  function close() {
    setRequest(null);
  }

  function confirm() {
    if (!canPress || inFlight.current) return;
    inFlight.current = true;
    submitInBackground({
      session: sessionId,
      section: 'prActions',
      change: { kind: 'prAction', action },
      send: async () => {
        await mutation.mutateAsync({ sessionId });
      },
      // The row keeps saying it is going out until the list is read again, so it never shows the old action (Close)
      // before the new one (Reopen). Joins the read `onMergeWritten` started. A failure is stored only after this
      // read, so the section judges it against a list that has caught up (do not drop this wait, failures included).
      idle: () => qc.invalidateQueries({ queryKey: keys.sessions() }, { cancelRefetch: false }),
    });
    close();
  }

  const title = target === null ? prActionLabel(action, t) : prActionTitle(action, target.number, t);
  return (
    <Dialog title={title} size="sm" role="alertdialog" onClose={close} initialFocus={cancelRef} fallbackFocus={firstActionRow} frameData={{ action }}>
      <div className={styles.body}>
        <p className={styles.text}>{prActionDescription(action, t)}</p>
        {reading && <p className={styles.muted}>{t('common.checkingPullRequest')}</p>}
        {mergeQuery.error !== null && (
          <p className={styles.error} role="alert">
            {t('merge.readFailed', { message: mergeQuery.error.message })}
          </p>
        )}
        {block !== null && (
          <p className={styles.warn} role="status" data-reason="">
            {t(block)}
          </p>
        )}
        <ButtonRow>
          <Button ref={cancelRef} onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" tone={action === 'close' ? 'danger' : 'accent'} disabled={!canPress} onClick={confirm}>
            {prActionLabel(action, t)}
          </Button>
        </ButtonRow>
      </div>
    </Dialog>
  );
}
