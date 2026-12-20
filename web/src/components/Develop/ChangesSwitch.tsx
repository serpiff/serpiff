import { useT } from '../../i18n';
import { FileDiffIcon } from '../Icons/FileDiffIcon';
import styles from '../ViewSwitch/ViewSwitch.module.css';

interface Props {
  /** The changes are shown instead of the chat (the button is pressed). */
  open: boolean;
  /** The files of the range now shown; `undefined` while no snapshot has been taken yet (no number). */
  count: number | undefined;
  onToggle: () => void;
}

/**
 * The Develop header's Changes toggle (docs/design.md §69 「入口」): the same one small button as Review's Commits toggle
 * (`ViewSwitch`, §28), the diff icon plus the number of files. It is pressed while the changes replace the chat;
 * clicking it again goes back to the chat.
 */
export function ChangesSwitch({ open, count, onToggle }: Props) {
  const t = useT();
  return (
    <button
      type="button"
      className={styles.toggle}
      aria-pressed={open}
      aria-label={count === undefined ? t('develop.changes.title') : t('develop.changes.titleCount', { n: count })}
      title={t('develop.changes.title')}
      onClick={onToggle}
    >
      <FileDiffIcon size={14} />
      {count !== undefined && <span className={styles.count}>{count}</span>}
    </button>
  );
}
