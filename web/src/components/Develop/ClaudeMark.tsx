import { useT } from '../../i18n';
import type { DevelopClaudeState } from '../../api/types';
import { developMark } from '../../lib/develop';
import { ClaudeDot } from '../ClaudeDot/ClaudeDot';
import { BellIcon } from '../Icons/BellIcon';
import styles from './DevelopList.module.css';

/** The mark left of a worktree's or a bot's row (docs/design.md §76): a `--warn` dot while Claude waits for an answer, a pulsing `--info` dot
 * while it answers, a `--warn` bell once it finished and waits for you; nothing otherwise (docs/design.md §59 「画面」). */
export function ClaudeMark({ claude, label: labelOverride }: { claude: DevelopClaudeState; label?: string }) {
  const t = useT();
  const mark = developMark(claude);
  if (mark === null) return <span className={styles.markSlot} aria-hidden="true" />;
  const label = labelOverride ?? t(mark === 'permission' ? 'develop.mark.permission' : mark === 'done' ? 'develop.mark.done' : 'develop.mark.busy');
  if (mark === 'done') {
    return (
      <span className={styles.markSlot}>
        <span className={styles.bell} data-mark="done" role="img" aria-label={label} title={label}>
          <BellIcon size={12} />
        </span>
      </span>
    );
  }
  return (
    <span className={styles.markSlot}>
      <ClaudeDot mark={mark} label={label} />
    </span>
  );
}

