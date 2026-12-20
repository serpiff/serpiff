import { useT } from '../../i18n';
import type { AppMode } from '../../lib/appMode';
import { NewWindowIcon } from '../Icons/NewWindowIcon';
import { IconButton } from '../IconButton/IconButton';
import styles from './AppModeToggle.module.css';

interface Props {
  /** The mode this window shows; the button opens the other one. */
  mode: AppMode;
  onOpen: () => void;
}

/**
 * The header's `Open Develop in New Window` / `Open Review in New Window` button, right of the mode toggle (docs/design.md §89
 * 「画面の中の入口」): the same as the Window menu's item, for a window that is alone. `HeaderModeToggle` shows it only then.
 */
export function OpenInNewWindowButton({ mode, onOpen }: Props) {
  const t = useT();
  const text = t(mode === 'review' ? 'mode.newWindow.develop' : 'mode.newWindow.review');
  return (
    <IconButton className={styles.toggle} size={24} frame="outline" tone="neutral" label={text} title={text} onClick={onOpen}>
      <NewWindowIcon size={16} />
    </IconButton>
  );
}
