import { useT } from '../../i18n';
import { CommitIcon } from '../Icons/CommitIcon';
import styles from './ViewSwitch.module.css';

interface Props {
  view: 'changes' | 'commits';
  /** The number of commits in the session, once known. */
  commitCount: number | undefined;
  onChange: (view: 'changes' | 'commits') => void;
}

/**
 * The header's Commits toggle (docs/design.md §28 "画面"; `g` toggles it): one
 * small button, the commit icon plus the number of commits in the session.
 * It is pressed while the Commits view is showing; clicking it again goes back
 * to Changes. One button rather than a `Changes | Commits` pair to save header width.
 */
export function ViewSwitch({ view, commitCount, onChange }: Props) {
  const t = useT();
  return (
    <button
      type="button"
      className={styles.toggle}
      aria-pressed={view === 'commits'}
      aria-label={commitCount === undefined ? t('common.commits') : t('diff.header.commitsCount', { n: commitCount })}
      title={t('common.withKey', { label: t('common.commits'), key: 'g' })}
      onClick={() => onChange(view === 'commits' ? 'changes' : 'commits')}
    >
      <CommitIcon />
      {commitCount !== undefined && <span className={styles.count}>{commitCount}</span>}
    </button>
  );
}
