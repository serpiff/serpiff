import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

import { useT } from '../../i18n';
import type { Key } from '../../i18n/en';
import { pendingPrAction, setSectionFailure, useSectionWrites } from '../../lib/detailsWrites';
import { prActionLabel } from '../../lib/prActions';
import type { PrAction } from '../../lib/prActions';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { PrClosedIcon } from '../Icons/PrClosedIcon';
import { PrDraftIcon } from '../Icons/PrDraftIcon';
import { PrOpenIcon } from '../Icons/PrOpenIcon';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import { SectionFailureLine, SendingStatus } from './SectionFailureLine';
import styles from './DetailsSections.module.css';
import { SLOT } from './usePrActionRows';
import type { PrActionRow } from './usePrActionRows';

const PENDING: Record<PrAction, Key> = {
  close: 'prAction.pending.close',
  reopen: 'prAction.pending.reopen',
  draft: 'prAction.pending.draft',
  ready: 'prAction.pending.ready',
};

const ICON: Record<PrAction, (size: number) => ReactNode> = {
  draft: (size) => <PrDraftIcon size={size} />,
  ready: (size) => <PrOpenIcon size={size} />,
  close: (size) => <PrClosedIcon size={size} />,
  reopen: (size) => <PrOpenIcon size={size} />,
};

/**
 * The pull request actions of the Details panel (Issue #1167, docs/design.md §68 「draft ⇄ ready for review」), the lines
 * GitHub's sidebar has above `Lock conversation`: the draft switch (`Convert to draft` / `Ready for review`) and
 * `Close pull request` (red) or `Reopen pull request`. A line has the padlock row's make-up (icon, one link button). The
 * lines (`rows`, from `usePrActionRows`, which `DetailsPanel` asks first so that it draws no empty section) are keyed by
 * their slot: when a write turns Close into Reopen the same button stays, with another label, and keeps the focus. Each
 * opens its confirmation (`PrActionDialog`), which gives the focus back to the line (the first one if it is gone). A line
 * that goes away only after the dialog closed (the state changed outside meanwhile) lets the focus fall to the page.
 *
 * The dialog closes when its button is pressed and the write goes on in the background (`lib/detailsWrites.ts`, §54
 * 「送ったら閉じる」): until the list has the new state the line of the pressed action (found by its slot, since the
 * action in the line may already have changed) says `Closing…` etc., dimmed, with a spinner, and both lines wait
 * (`aria-disabled`). A failure is one line above the rows, with `Retry`; with no section on screen it is a toast.
 */
export function PrActionsSection({ sessionId, rows }: { sessionId: number; rows: PrActionRow[] }) {
  const t = useT();
  const setRequest = useAppStore((s) => s.setPrActionRequest);
  const rootRef = useRef<HTMLDivElement>(null);
  const { pending, failure: written } = useSectionWrites(sessionId, 'prActions');
  // A failure of an action the rows no longer offer (the state moved meanwhile: closed outside, so a failed Ready for
  // review now sits over Reopen) says nothing about them: not drawn, and dropped so it does not return if the state flips back.
  // The section only mounts with rows, so `rows` are real here.
  const stale = written?.kind === 'error' && written.prAction !== undefined && !rows.some((r) => r.action === written.prAction);
  const failure = stale ? undefined : written;
  useEffect(() => {
    if (stale) setSectionFailure(sessionId, 'prActions', undefined);
  }, [stale, written, sessionId]);
  const sending = pendingPrAction(pending);
  const sendingText = sending === undefined ? '' : t(PENDING[sending]);
  return (
    <div className={styles.content} ref={rootRef} tabIndex={-1}>
      <SectionFailureLine failure={failure} section="prActions" onRetry={() => rootRef.current?.focus()} />
      <SendingStatus sending={sending !== undefined} text={sendingText} />
      {rows.map(({ slot, action }) => {
        const mine = sending !== undefined && SLOT[sending] === slot;
        return (
          <div key={slot} className={mine ? `${styles.lockLine} ${styles.rowSending}` : styles.lockLine} data-pr-action={action} aria-busy={mine || undefined}>
            {ICON[action](14)}
            <Button
              variant="link"
              tone={action === 'close' ? 'danger' : action === 'reopen' ? 'neutral' : 'accent'}
              size="sm"
              aria-haspopup="dialog"
              aria-disabled={sending !== undefined || undefined}
              onClick={() => (sending === undefined ? setRequest({ sessionId, action }) : undefined)}
            >
              {mine ? <span>{sendingText}</span> : prActionLabel(action, t)}
            </Button>
            {mine && <RunSpinner />}
          </div>
        );
      })}
    </div>
  );
}
