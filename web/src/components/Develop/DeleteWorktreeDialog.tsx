import { useDeleteDevelop, useDevelopRemovalCheck } from '../../api/queries';
import { useT } from '../../i18n';
import type { DevelopSessionRow } from '../../lib/develop';
import { Button } from '../Button/Button';
import { ButtonRow } from '../Button/ButtonRow';
import { Dialog } from '../Dialog/Dialog';
import styles from './DeleteWorktreeDialog.module.css';

interface Props {
  row: DevelopSessionRow;
  onClose: () => void;
}

/**
 * The confirmation of `Delete` on a Develop row (docs/design.md §59 「削除」「削除を裏で進める」). A worktree serpiff
 * made (`worktree_mode: develop`) is removed with `git worktree remove`. The dialog asks the removal check when it
 * opens (every time) and says what blocks the deletion from the start: uncommitted changes, commits only a detached
 * HEAD holds, git's refusal (each with `Delete anyway`, `?force=1`) or a lock (not even `--force` removes it).
 * `Delete` cannot be pressed until the check answers; a failed check lets it be pressed (the DELETE checks again).
 * Confirming closes the dialog at once: the deletion goes on in the background and its result is a toast
 * (`deleteDevelopMutationOptions`). An adopted worktree (External) is only taken off the list, with no check.
 */
export function DeleteWorktreeDialog({ row, onClose }: Props) {
  const t = useT();
  const remove = useDeleteDevelop();
  const removesDisk = row.session.worktree_mode === 'develop';
  const check = useDevelopRemovalCheck(row.session.id, removesDisk);
  const checking = removesDisk && check.isPending;
  const blocker = check.data?.blocker ?? null;
  // `Delete anyway` goes past every blocker but a lock.
  const forces = blocker !== null && blocker !== 'worktree_locked';

  function run() {
    remove.mutate({ id: row.session.id, force: forces, name: row.name });
    onClose();
  }

  return (
    <Dialog title={t('develop.delete.title')} size="sm" role="alertdialog" onClose={onClose}>
      <div className={styles.body}>
        <p className={styles.text}>
          {removesDisk
            ? t(row.session.develop_owns_branch ? 'develop.delete.body' : 'develop.delete.bodyKeepsBranch', {
                name: row.name,
                branch: row.branch,
              })
            : t('develop.delete.bodyExternal', { name: row.name })}
        </p>
        {blocker !== null && (
          <p className={styles.warn} role="alert">
            {blocker === 'worktree_locked'
              ? t('develop.delete.locked', { path: row.session.worktree_path })
              : blocker === 'worktree_remove_refused'
              ? t('develop.delete.refused', { message: check.data?.message ?? '' })
              : t(blocker === 'detached_commits' ? 'develop.delete.detachedCommits' : 'develop.delete.dirty')}
          </p>
        )}
        <ButtonRow>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          {blocker !== 'worktree_locked' && (
            <Button variant="primary" tone="danger" disabled={checking} onClick={run}>
              {forces ? t('develop.delete.anyway') : t('develop.delete.confirm')}
            </Button>
          )}
        </ButtonRow>
      </div>
    </Dialog>
  );
}
