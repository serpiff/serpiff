// The Suggestions header's `Run` button (docs/design.md §24 "実行中の Run ボタン",
// Issue #389). Idle: opens the run dialog. While a run is in progress it reads
// `Running…`, a light circles its border, and it is NOT `disabled` (that would
// dim the light): pressing it does nothing then (the panel, where `Running…` and
// `Cancel` live, is always open when this button is on screen, §13「レールと 1 区画ずつの表示」),
// and never opens the dialog.

import { useT } from '../../i18n';
import { Button } from '../Button/Button';
import styles from './SidebarPanels.module.css';

export function SuggestionsRunButton({
  running,
  onOpenDialog,
}: {
  running: boolean;
  onOpenDialog: () => void;
}) {
  const t = useT();
  return (
    <Button
      variant="primary"
      tone="ai"
      size="xs"
      focusRing="inside"
      className={running ? `${styles.runBtn} ${styles.runBtnRunning}` : styles.runBtn}
      onClick={() => {
        if (!running) onOpenDialog();
      }}
      aria-haspopup={running ? undefined : 'dialog'}
      title={running ? t('sidebar.suggestions.runningTitle') : t('sidebar.suggestions.runTitle')}
    >
      {running ? t('sidebar.suggestions.runningButton') : t('sidebar.suggestions.runOpen')}
    </Button>
  );
}
