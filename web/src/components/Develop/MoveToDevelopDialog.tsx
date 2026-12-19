import { useState } from 'react';

import { useMoveToDevelop, useSessions } from '../../api/queries';
import type { DevelopMovePlan, SessionRecord } from '../../api/types';
import { useT } from '../../i18n';
import { developPathPreview, isValidDevelopName } from '../../lib/develop';
import { isDevelopSessionIn } from '../../lib/developErrors';
import { announceMoved, errorFailure, refusalFailure } from '../../lib/developMove';
import type { MoveFailure } from '../../lib/developMove';
import { errorMarkText } from '../../lib/errorMark';
import { ApiError } from '../../api/client';
import { useAppStore } from '../../store';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import formStyles from '../NewSessionForm/NewSessionForm.module.css';
import styles from './MoveToDevelopDialog.module.css';
import { WorktreeName } from './WorktreeName';

interface Props {
  session: Pick<SessionRecord, 'id' | 'kind' | 'title'>;
  plan: DevelopMovePlan;
  /** Only the refusal and the button that opens the session it names: for a refusal that came without the dialog being
   * asked for (an External worktree), where the session's facts are nothing the user was shown. */
  refusalOnly?: boolean;
  onClose: () => void;
  /** Where the focus goes on closing when the opener is gone (the dialog mounts after the plan's await). */
  fallbackFocus?: () => HTMLElement | null;
}

/**
 * The `Move to Develop` dialog (docs/design.md §59 「Review のセッションを Develop へ移す」): what the session
 * becomes in the Develop mode, before the Claude chats and terminals of a Managed one are stopped. A branch that is
 * checked out in another worktree (`existing_worktree`) uses that one: no `Name`. A refusal the plan already knows
 * is shown at once and the button is off; one that names a session already in the list offers to open it. Success
 * opens the session in the Develop mode.
 */
export function MoveToDevelopDialog({ session, plan, refusalOnly = false, onClose, fallbackFocus }: Props) {
  const t = useT();
  const move = useMoveToDevelop();
  const [name, setName] = useState(plan.default_name);
  const [nameOpen, setNameOpen] = useState(false);
  const [failed, setFailed] = useState<MoveFailure | null>(null);
  const isDevelopSession = isDevelopSessionIn(useSessions().data);
  const busy = move.isPending;
  const existing = plan.existing_worktree_display;
  const pathPreview = developPathPreview(plan.dest_dir_display, name);
  const refusal = plan.refusal === null ? null : refusalFailure(plan.refusal, pathPreview ?? name);
  const shown = failed ?? refusal;
  // The branch is not known when the plan was refused before it was chosen (a fork's PR): nothing to show of it.
  const hasBranch = plan.branch !== null && !refusalOnly;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || refusal !== null) return;
    if (existing === null && !isValidDevelopName(name.trim())) {
      setNameOpen(true);
      setFailed({ mark: { key: name.trim() === '' ? 'develop.error.nameRequired' : 'develop.error.invalidName' } });
      return;
    }
    setFailed(null);
    try {
      const response = await move.mutateAsync({ sessionId: session.id, ...(existing === null ? { name: name.trim() } : {}) });
      // Not tied to this dialog: it goes on if the dialog is gone by now.
      announceMoved(t, response);
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'path_exists') setNameOpen(true);
      setFailed(errorFailure(err, pathPreview ?? name));
    }
  }

  return (
    <Dialog title={t('develop.move.title')} size="sm" busy={busy} onClose={onClose} fallbackFocus={fallbackFocus}>
      <form className={styles.body} onSubmit={(e) => void submit(e)} noValidate>
        {!refusalOnly && (
          <div className={styles.session}>
            {session.kind.type === 'pull_request' ? (
              <>
                <span>{t('common.prNumber', { n: session.kind.number })}</span>
                {session.title !== null && <span className={styles.sessionTitle}>{session.title}</span>}
              </>
            ) : (
              <span className={styles.sessionTitle}>{session.kind.name}</span>
            )}
          </div>
        )}
        {hasBranch && (
          <dl className={styles.facts}>
            <dt>{t('develop.dialog.branch')}</dt>
            <dd>
              {plan.upstream !== null
                ? t('develop.move.branchUpstream', { branch: plan.branch ?? '', upstream: plan.upstream })
                : plan.branch}
            </dd>
            {(existing !== null || !nameOpen) && (
              <>
                <dt>{t('develop.dialog.worktree')}</dt>
                <dd>
                  {existing !== null ? (
                    t('develop.move.existingWorktree', { path: existing })
                  ) : (
                    <WorktreeName
                      name={name}
                      pathPreview={pathPreview}
                      open={false}
                      busy={busy}
                      changeDisabled={refusal !== null}
                      plainPath
                      onOpen={() => setNameOpen(true)}
                      onChange={setName}
                    />
                  )}
                </dd>
              </>
            )}
          </dl>
        )}
        {hasBranch && existing === null && nameOpen && (
          <WorktreeName
            name={name}
            pathPreview={pathPreview}
            open
            busy={busy}
            onOpen={() => setNameOpen(true)}
            onChange={(next) => {
              setName(next);
              setFailed(null);
            }}
          />
        )}
        {!refusalOnly && (
          <p className={styles.notes}>
            <span>{t('develop.move.noteStops')}</span>
            <span>{t('develop.move.noteHistory')}</span>
            <span>{t('develop.move.noteKept')}</span>
          </p>
        )}
        {shown && (
          <div className={formStyles.error} role="alert">
            {errorMarkText(t, shown.mark)}
          </div>
        )}
        <ButtonRow className={formStyles.actions}>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          {shown?.existingSessionId !== undefined && (
            <Button
              onClick={() => {
                // The branch's own session may be a Review one: it is opened where it is.
                const id = shown.existingSessionId!;
                const inReview = shown.existingIs === 'branch' && !isDevelopSession(id);
                if (inReview) useAppStore.getState().openSessionInReview(id);
                else useAppStore.getState().openSessionInDevelop(id);
                onClose();
              }}
              disabled={busy}
            >
              {shown.existingIs === 'branch' && !isDevelopSession(shown.existingSessionId!)
                ? t('develop.move.openExistingReview')
                : t('develop.move.openExisting')}
            </Button>
          )}
          <Button type="submit" variant="primary" busy={busy} disabled={busy || refusal !== null}>
            {busy ? t('develop.move.moving') : t('develop.move.confirm')}
          </Button>
        </ButtonRow>
      </form>
    </Dialog>
  );
}
