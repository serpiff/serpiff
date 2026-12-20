import { useT } from '../../i18n';
import { RunSpinner } from '../RunSpinner/RunSpinner';
import styles from './DevelopCreating.module.css';

/**
 * The middle of the Develop screen while the chosen row is a worktree being made (docs/design.md §59 「作成を裏で進める」):
 * a spinner, `Creating the worktree…` and the worktree's name. The session does not exist yet, so there is no chat.
 */
export function DevelopCreating({ name }: { name: string }) {
  const t = useT();
  return (
    <div className={styles.root} role="status" data-testid="develop-creating">
      <RunSpinner size={16} />
      <p className={styles.text}>{t('develop.create.center')}</p>
      <p className={styles.name} title={name}>
        {name}
      </p>
    </div>
  );
}
