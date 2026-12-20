import { useT } from '../../i18n';
import type { AppMode } from '../../lib/appMode';
import { DevelopModeIcon } from '../Icons/DevelopModeIcon';
import { ReviewModeIcon } from '../Icons/ReviewModeIcon';
import { IconButton } from '../IconButton/IconButton';
import styles from './AppModeToggle.module.css';

interface Props {
  mode: AppMode;
  onChange: (mode: AppMode) => void;
}

/**
 * The mode toggle at the left end of the header bar (docs/design.md §59 「モードのトグル」): one
 * button (with the outline frame, so it reads as a button) that swaps Review and Develop each
 * time it is pressed. The icon draws the current mode
 * (R or D; §14 「トグルのアイコンは今の状態を描く」, §51 `stateInIcon`), so there is no pressed
 * background. Its name is `Develop mode` with `aria-pressed` on in the Develop mode; the hover text
 * says the current mode and what pressing does.
 */
export function AppModeToggle({ mode, onChange }: Props) {
  const t = useT();
  const develop = mode === 'develop';
  return (
    <IconButton
      className={styles.toggle}
      size={24}
      frame="outline"
      pressed={develop}
      stateInIcon
      label={t('mode.develop')}
      title={t(develop ? 'mode.toggle.develop' : 'mode.toggle.review')}
      data-mode={mode}
      onClick={() => onChange(develop ? 'review' : 'develop')}
    >
      {develop ? <DevelopModeIcon size={16} /> : <ReviewModeIcon size={16} />}
    </IconButton>
  );
}
